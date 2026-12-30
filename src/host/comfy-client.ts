import { createHash, randomBytes } from 'node:crypto';
import { access, open, readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { ComfyPromptGraph, ComfySystemStatsPayload } from '../shared/index.js';
import { extractRuntimeModelPathsFromArgv, mergeParsedExtraModelPaths, type ParsedExtraModelPaths } from './distro-detector.js';
import {
  EnvSecurityError,
  resolveAndValidateComfyDestination,
  type ResolvedComfyDestination,
} from './env-security.js';
import type { DnsLookupFn } from './network-security.js';

export interface ComfyOutputImageRef {
  readonly filename: string;
  readonly subfolder: string;
  readonly type: string;
}

export interface ComfyPromptHistoryEntry {
  readonly status: {
    readonly status_str: string;
    readonly completed: boolean;
    readonly messages?: readonly unknown[];
  };
  readonly outputs: Readonly<Record<string, { readonly images?: readonly ComfyOutputImageRef[] }>>;
}

/**
 * R2-06: Authoritative entity identity proof returned by an external ComfyUI instance
 * for a pinned LoRA path so Host can cryptographically verify digest equivalence.
 */
export interface ExternalLoraIdentityProof {
  readonly loraName?: string;
  readonly sha256?: string;
  readonly resolvedPath?: string;
  readonly dev?: string | number | bigint;
  readonly ino?: string | number | bigint;
}

/**
 * Thrown ONLY when ComfyUI HTTP `/prompt` explicitly parsed and rejected the prompt
 * (HTTP 400..499 or non-empty `node_errors`), proving the backend did NOT enqueue `promptId` (R1-10 P0).
 * Transport timeouts, socket resets, and HTTP 5xx errors do NOT use this class because the backend
 * may have already accepted and started executing `promptId`.
 */
export class ComfyPromptRejectedError extends Error {
  readonly code = 'E_COMFY_PROMPT_REJECTED' as const;
  readonly httpStatus: number;

  constructor(message: string, httpStatus = 400) {
    super(message);
    this.name = 'ComfyPromptRejectedError';
    this.httpStatus = httpStatus;
  }
}

export interface ComfyBinaryPreviewEvent {
  readonly eventType: number;
  readonly imageFormat: 'png' | 'jpeg';
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly imageBytes: Buffer;
  readonly dataUrl: string;
}

export type ComfyWsMessageEvent =
  | { readonly kind: 'status'; readonly queueRemaining: number; readonly sid?: string }
  | { readonly kind: 'execution_start'; readonly promptId: string; readonly timestamp?: number }
  | { readonly kind: 'executing'; readonly promptId?: string; readonly nodeId: string | null }
  | {
      readonly kind: 'progress';
      readonly promptId?: string;
      readonly nodeId?: string;
      readonly value: number;
      readonly max: number;
    }
  | {
      readonly kind: 'executed';
      readonly promptId?: string;
      readonly nodeId: string;
      readonly images: readonly ComfyOutputImageRef[];
    }
  | { readonly kind: 'execution_success'; readonly promptId: string; readonly timestamp?: number }
  | {
      readonly kind: 'execution_error';
      readonly promptId?: string;
      readonly nodeId?: string;
      readonly nodeType?: string;
      readonly exceptionMessage: string;
    }
  | { readonly kind: 'execution_interrupted'; readonly promptId?: string }
  | { readonly kind: 'preview_binary'; readonly preview: ComfyBinaryPreviewEvent }
  | { readonly kind: 'unknown_json'; readonly rawType: string; readonly data: unknown };

export interface ComfyWsSession {
  readonly clientId: string;
  readonly wsUrl: string;
  readonly isOpen: boolean;
  /** Observed TCP peer IP address connected by the pinned socket (W3R-05). */
  readonly connectedPeerAddress?: string;
  close(): void;
}

export interface SharedModelsCatalog {
  readonly sharedRoot: string;
  readonly directoryExists: boolean;
  readonly unetModels: readonly string[];
  readonly clipModels: readonly string[];
  readonly vaeModels: readonly string[];
  readonly checkpoints: readonly string[];
  readonly loras: readonly string[];
  readonly upscaleModels: readonly string[];
  readonly clipVisionModels?: readonly string[];
  readonly ipadapterModels?: readonly string[];
  readonly controlnetModels: readonly string[];
}

export interface ComfyPinnedHttpRequestParams {
  readonly targetUrl: URL;
  readonly dest: ResolvedComfyDestination;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array | Buffer;
  readonly signal?: AbortSignal;
  readonly tlsServername?: string;
}

export type ComfyPinnedHttpTransport = (
  params: ComfyPinnedHttpRequestParams,
) => Promise<Response>;

export interface ComfyClientOptions {
  readonly getAuthHeaders?: () => Readonly<Record<string,string>>;
  readonly getBaseUrl: () => string;
  readonly getTrustedRemoteOrigins?: () => ReadonlySet<string>;
  readonly dnsLookup?: DnsLookupFn;
  readonly defaultTimeoutMs?: number;
  /**
   * Legacy fetch override (permitted ONLY when resolved target hostname is already an IP literal;
   * non-IP hostnames require `pinnedHttpTransport` or the default pinned Node HTTP/HTTPS client
   * so DNS pinning + preserved Host + TLS SNI/identity checks can never be bypassed).
   */
  readonly fetchImpl?: typeof fetch;
  /** Pinned-IP aware HTTP transport receiving validated `dest.pinnedIp`, `Host`, and `tlsServername`. */
  readonly pinnedHttpTransport?: ComfyPinnedHttpTransport;
  /** Optional trusted CA certificate(s) for HTTPS/WSS connections (rejectUnauthorized always remains true). */
  readonly tlsCa?: string | Buffer | ReadonlyArray<string | Buffer>;
}

function normalizeBaseUrl(rawBaseUrl: string): string {
  return rawBaseUrl.trim().replace(/\/+$/, '');
}

export function deriveComfyWsUrl(baseUrl: string, clientId: string): string {
  const parsed = new URL(normalizeBaseUrl(baseUrl));
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = '/ws';
  parsed.search = '';
  parsed.searchParams.set('clientId', clientId);
  return parsed.toString();
}

/**
 * Decodes a ComfyUI binary WebSocket preview frame:
 * - uint32BE(0): eventType (1 = PREVIEW_IMAGE)
 * - uint32BE(4): format (2 = PNG, 1 = JPEG)
 * - bytes[8..]: image payload
 */
export function parseComfyBinaryFrame(raw: Buffer): ComfyBinaryPreviewEvent | null {
  if (raw.length <= 8) return null;
  const eventType = raw.readUInt32BE(0);
  if (eventType !== 1) return null;
  const formatCode = raw.readUInt32BE(4);
  const imageFormat: 'png' | 'jpeg' = formatCode === 1 ? 'jpeg' : 'png';
  const mimeType = imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
  const imageBytes = raw.subarray(8);
  return {
    eventType,
    imageFormat,
    mimeType,
    imageBytes,
    dataUrl: `data:${mimeType};base64,${imageBytes.toString('base64')}`,
  };
}

function normalizeImageList(rawImages: unknown): ComfyOutputImageRef[] {
  if (!Array.isArray(rawImages)) return [];
  const list: ComfyOutputImageRef[] = [];
  for (const item of rawImages) {
    if (item && typeof item === 'object' && 'filename' in item) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.filename === 'string' && rec.filename.length > 0) {
        list.push({
          filename: rec.filename,
          subfolder: typeof rec.subfolder === 'string' ? rec.subfolder : '',
          type: typeof rec.type === 'string' ? rec.type : 'output',
        });
      }
    }
  }
  return list;
}

export function parseComfyJsonFrame(rawText: string): ComfyWsMessageEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const envelope = parsed as Record<string, unknown>;
  const type = typeof envelope.type === 'string' ? envelope.type : '';
  if (!type) return null;
  const data =
    envelope.data && typeof envelope.data === 'object'
      ? (envelope.data as Record<string, unknown>)
      : {};

  switch (type) {
    case 'status': {
      const statusObj =
        data.status && typeof data.status === 'object'
          ? (data.status as Record<string, unknown>)
          : {};
      const execInfo =
        statusObj.exec_info && typeof statusObj.exec_info === 'object'
          ? (statusObj.exec_info as Record<string, unknown>)
          : {};
      const queueRemaining =
        typeof execInfo.queue_remaining === 'number' && Number.isFinite(execInfo.queue_remaining)
          ? execInfo.queue_remaining
          : 0;
      return {
        kind: 'status',
        queueRemaining,
        ...(typeof data.sid === 'string' ? { sid: data.sid } : {}),
      };
    }
    case 'execution_start': {
      if (typeof data.prompt_id !== 'string') return null;
      return {
        kind: 'execution_start',
        promptId: data.prompt_id,
        ...(typeof data.timestamp === 'number' ? { timestamp: data.timestamp } : {}),
      };
    }
    case 'executing': {
      const nodeId = typeof data.node === 'string' ? data.node : null;
      return {
        kind: 'executing',
        nodeId,
        ...(typeof data.prompt_id === 'string' ? { promptId: data.prompt_id } : {}),
      };
    }
    case 'progress': {
      const value = typeof data.value === 'number' ? data.value : 0;
      const max = typeof data.max === 'number' && data.max > 0 ? data.max : 1;
      return {
        kind: 'progress',
        value,
        max,
        ...(typeof data.prompt_id === 'string' ? { promptId: data.prompt_id } : {}),
        ...(typeof data.node === 'string' ? { nodeId: data.node } : {}),
      };
    }
    case 'executed': {
      if (typeof data.node !== 'string') return null;
      const outputObj =
        data.output && typeof data.output === 'object'
          ? (data.output as Record<string, unknown>)
          : {};
      return {
        kind: 'executed',
        nodeId: data.node,
        images: normalizeImageList(outputObj.images),
        ...(typeof data.prompt_id === 'string' ? { promptId: data.prompt_id } : {}),
      };
    }
    case 'execution_success': {
      if (typeof data.prompt_id !== 'string') return null;
      return {
        kind: 'execution_success',
        promptId: data.prompt_id,
        ...(typeof data.timestamp === 'number' ? { timestamp: data.timestamp } : {}),
      };
    }
    case 'execution_error': {
      return {
        kind: 'execution_error',
        exceptionMessage:
          typeof data.exception_message === 'string'
            ? data.exception_message
            : 'ComfyUI execution failed',
        ...(typeof data.prompt_id === 'string' ? { promptId: data.prompt_id } : {}),
        ...(typeof data.node_id === 'string' ? { nodeId: data.node_id } : {}),
        ...(typeof data.node_type === 'string' ? { nodeType: data.node_type } : {}),
      };
    }
    case 'execution_interrupted': {
      return {
        kind: 'execution_interrupted',
        ...(typeof data.prompt_id === 'string' ? { promptId: data.prompt_id } : {}),
      };
    }
    default:
      return {
        kind: 'unknown_json',
        rawType: type,
        data,
      };
  }
}

async function hasValidGgufMagicPrefix(filePath: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const head = Buffer.alloc(8);
    const { bytesRead } = await fh.read(head, 0, 8, 0);
    if (bytesRead < 8) return false;
    const isMagic =
      head[0] === 0x47 && head[1] === 0x47 && head[2] === 0x55 && head[3] === 0x46; // 'GGUF'
    const version = head.readUInt32LE(4);
    return isMagic && (version === 2 || version === 3);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function collectModelFilesInDir(
  baseDir: string,
  currentRel = '',
  allowGguf = false,
): Promise<string[]> {
  const fullDir = currentRel ? path.join(baseDir, currentRel) : baseDir;
  let entries;
  try {
    entries = await readdir(fullDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const collected: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === '_pinned') {
      continue;
    }
    const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collected.push(...(await collectModelFilesInDir(baseDir, relPath, allowGguf)));
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.safetensors')) {
        collected.push(relPath);
      } else if (allowGguf && lower.endsWith('.gguf')) {
        const fullFile = path.join(baseDir, relPath);
        if (await hasValidGgufMagicPrefix(fullFile)) {
          collected.push(relPath);
        }
      }
    }
  }
  return collected.sort((a, b) => a.localeCompare(b));
}

async function collectSafetensorsInDir(baseDir: string, currentRel = ''): Promise<string[]> {
  return collectModelFilesInDir(baseDir, currentRel, false);
}

function dedupeSorted(lists: readonly (readonly string[])[]): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      if (item.trim().length > 0) set.add(item);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Scans `ComfyUI-Shared/models/*` for `.safetensors` assets without touching ComfyUI source dir
 * or starting any Python process (PROJECT_RULES.md §1 & §4.1).
 */
export async function scanSharedModelsDir(sharedDir: string): Promise<SharedModelsCatalog> {
  const resolvedRoot = path.resolve(sharedDir);
  let directoryExists = false;
  try {
    await access(resolvedRoot);
    directoryExists = true;
  } catch {
    directoryExists = false;
  }

  if (!directoryExists) {
    return {
      sharedRoot: resolvedRoot,
      directoryExists: false,
      unetModels: [],
      clipModels: [],
      vaeModels: [],
      checkpoints: [],
      loras: [],
      upscaleModels: [],
      controlnetModels: [],
    };
  }

  const modelsRoot = path.join(resolvedRoot, 'models');
  const [unetA, unetB, clipA, clipB, vaeModels, checkpoints, loras, upscaleModels, clipVisionModels, ipadapterModels, controlnetModels] =
    await Promise.all([
      collectModelFilesInDir(path.join(modelsRoot, 'unet'), '', true),
      collectModelFilesInDir(path.join(modelsRoot, 'diffusion_models'), '', true),
      collectModelFilesInDir(path.join(modelsRoot, 'clip'), '', true),
      collectModelFilesInDir(path.join(modelsRoot, 'text_encoders'), '', true),
      collectSafetensorsInDir(path.join(modelsRoot, 'vae')),
      collectSafetensorsInDir(path.join(modelsRoot, 'checkpoints')),
      collectSafetensorsInDir(path.join(modelsRoot, 'loras')),
      collectSafetensorsInDir(path.join(modelsRoot, 'upscale_models')),
      collectSafetensorsInDir(path.join(modelsRoot, 'clip_vision')),
      collectSafetensorsInDir(path.join(modelsRoot, 'ipadapter')),
      collectSafetensorsInDir(path.join(modelsRoot, 'controlnet')),
    ]);

  return {
    sharedRoot: resolvedRoot,
    directoryExists: true,
    unetModels: dedupeSorted([unetA, unetB]),
    clipModels: dedupeSorted([clipA, clipB]),
    vaeModels,
    checkpoints,
    loras,
    upscaleModels,
    clipVisionModels,
    ipadapterModels,
    controlnetModels,
  };
}

export interface MergedModelScanOptions {
  readonly comfyCodeDir?: string;
  readonly extraModelPaths?: ParsedExtraModelPaths | null;
}

/**
 * Merges `.safetensors` models across:
 * 1) `primaryAssetRoot/models/*` (shared or in-place `<ComfyUI>/models/*`),
 * 2) `<comfyCodeDir>/models/*` (when distinct from `primaryAssetRoot`), and
 * 3) All external shared directories parsed from `extra_model_paths.yaml` (e.g. WebUI/Forge/StabilityMatrix).
 */
export async function scanMergedModelsCatalog(
  primaryAssetRoot: string,
  options?: MergedModelScanOptions,
): Promise<SharedModelsCatalog> {
  const baseCatalog = await scanSharedModelsDir(primaryAssetRoot);
  const codeDir = options?.comfyCodeDir ? path.resolve(options.comfyCodeDir) : '';
  const extra = options?.extraModelPaths ?? null;

  const hasDistinctCodeDir =
    Boolean(codeDir) && codeDir.toLowerCase() !== baseCatalog.sharedRoot.toLowerCase();
  if (!hasDistinctCodeDir && !extra) {
    return baseCatalog;
  }

  const codeCatalog = hasDistinctCodeDir ? await scanSharedModelsDir(codeDir) : null;
  const scanMany = async (
    dirs: readonly string[] | undefined,
    allowGguf = false,
  ): Promise<string[]> => {
    if (!dirs || dirs.length === 0) return [];
    const lists = await Promise.all(dirs.map((d) => collectModelFilesInDir(d, '', allowGguf)));
    return dedupeSorted(lists);
  };

  const [extraCkpts, extraUnets, extraClips, extraVaes, extraLoras, extraUpscales, extraControlnets] = extra
    ? await Promise.all([
        scanMany(extra.checkpointsDirs, false),
        scanMany(extra.unetDirs, true),
        scanMany(extra.clipDirs, true),
        scanMany(extra.vaeDirs, false),
        scanMany(extra.lorasDirs, false),
        scanMany(extra.upscaleModelsDirs, false),
        scanMany(extra.controlnetDirs, false),
      ])
    : [[], [], [], [], [], [], []];

  return {
    sharedRoot: baseCatalog.sharedRoot,
    directoryExists: baseCatalog.directoryExists || Boolean(codeCatalog?.directoryExists) || Boolean(extra && extra.allRoots.length > 0),
    unetModels: dedupeSorted([
      baseCatalog.unetModels,
      codeCatalog?.unetModels ?? [],
      extraUnets,
    ]),
    clipModels: dedupeSorted([
      baseCatalog.clipModels,
      codeCatalog?.clipModels ?? [],
      extraClips,
    ]),
    vaeModels: dedupeSorted([
      baseCatalog.vaeModels,
      codeCatalog?.vaeModels ?? [],
      extraVaes,
    ]),
    checkpoints: dedupeSorted([
      baseCatalog.checkpoints,
      codeCatalog?.checkpoints ?? [],
      extraCkpts,
    ]),
    loras: dedupeSorted([
      baseCatalog.loras,
      codeCatalog?.loras ?? [],
      extraLoras,
    ]),
    upscaleModels: dedupeSorted([
      baseCatalog.upscaleModels,
      codeCatalog?.upscaleModels ?? [],
      extraUpscales,
    ]),
    clipVisionModels: dedupeSorted([baseCatalog.clipVisionModels ?? [], codeCatalog?.clipVisionModels ?? []]),
    ipadapterModels: dedupeSorted([baseCatalog.ipadapterModels ?? [], codeCatalog?.ipadapterModels ?? []]),
    controlnetModels: dedupeSorted([
      baseCatalog.controlnetModels,
      codeCatalog?.controlnetModels ?? [],
      extraControlnets,
    ]),
  };
}

function readComboChoices(
  objectInfo: Readonly<Record<string, unknown>>,
  nodeClass: string,
  fieldName: string,
): string[] {
  const nodeDef = objectInfo[nodeClass];
  if (!nodeDef || typeof nodeDef !== 'object') return [];
  const inputDef = (nodeDef as Record<string, unknown>).input;
  if (!inputDef || typeof inputDef !== 'object') return [];
  const requiredDef = (inputDef as Record<string, unknown>).required;
  if (!requiredDef || typeof requiredDef !== 'object') return [];
  const fieldTuple = (requiredDef as Record<string, unknown>)[fieldName];
  if (!Array.isArray(fieldTuple) || !Array.isArray(fieldTuple[0])) return [];
  return (fieldTuple[0] as unknown[]).filter((x): x is string => typeof x === 'string');
}

export function extractRawLoraChoicesFromObjectInfo(
  objectInfo: Readonly<Record<string, unknown>>,
): string[] {
  return readComboChoices(objectInfo, 'LoraLoader', 'lora_name');
}

export function extractModelsFromObjectInfo(
  objectInfo: Readonly<Record<string, unknown>>,
  sharedRoot: string,
): SharedModelsCatalog {
  return {
    sharedRoot,
    directoryExists: false,
    unetModels: dedupeSorted([
      readComboChoices(objectInfo, 'UNETLoader', 'unet_name'),
      readComboChoices(objectInfo, 'UnetLoaderGGUF', 'unet_name'),
    ]),
    clipModels: dedupeSorted([
      readComboChoices(objectInfo, 'CLIPLoader', 'clip_name'),
      readComboChoices(objectInfo, 'CLIPLoaderGGUF', 'clip_name'),
    ]),
    vaeModels: readComboChoices(objectInfo, 'VAELoader', 'vae_name'),
    checkpoints: readComboChoices(objectInfo, 'CheckpointLoaderSimple', 'ckpt_name'),
    loras: readComboChoices(objectInfo, 'LoraLoader', 'lora_name').filter(
      (x) => !/(^|[\\/])_pinned([\\/]|$)/i.test(x),
    ),
    upscaleModels: readComboChoices(objectInfo, 'UpscaleModelLoader', 'model_name'),
    clipVisionModels: readComboChoices(objectInfo, 'CLIPVisionLoader', 'clip_name'),
    ipadapterModels: readComboChoices(objectInfo, 'IPAdapterModelLoader', 'ipadapter_file'),
    controlnetModels: readComboChoices(objectInfo, 'ControlNetLoader', 'control_net_name'),
  };
}

function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`ComfyUI HTTP request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new Error('Aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason ?? new Error('Aborted'));
      return { signal: controller.signal, cleanup: () => {} };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 64 * 1024 * 1024;

function buildPinnedLookupFn(dest: ResolvedComfyDestination): NonNullable<http.RequestOptions['lookup']> {
  return ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (...args: unknown[]) => void,
  ) => {
    const cb = typeof optionsOrCb === 'function' ? (optionsOrCb as (...args: unknown[]) => void) : maybeCb;
    const opts = typeof optionsOrCb === 'object' && optionsOrCb !== null ? (optionsOrCb as { all?: boolean }) : {};
    if (!cb) return;
    if (opts.all) {
      cb(null, [{ address: dest.pinnedIp, family: dest.pinnedFamily }]);
    } else {
      cb(null, dest.pinnedIp, dest.pinnedFamily);
    }
  }) as unknown as NonNullable<http.RequestOptions['lookup']>;
}

function writeMaskedWsControlFrame(socket: Duplex, opcode: number, payload: Buffer): void {
  if (socket.destroyed || !socket.writable) return;
  const trimmed = payload.subarray(0, 125);
  const maskKey = randomBytes(4);
  const frame = Buffer.allocUnsafe(2 + 4 + trimmed.length);
  frame[0] = 0x80 | (opcode & 0x0f);
  frame[1] = 0x80 | trimmed.length;
  maskKey.copy(frame, 2);
  for (let i = 0; i < trimmed.length; i += 1) {
    frame[6 + i] = trimmed[i]! ^ maskKey[i & 3]!;
  }
  try {
    socket.write(frame);
  } catch {
    // ignore write on closing socket
  }
}

async function connectPinnedNodeWebSocket(params: {
  readonly authHeaders?: Readonly<Record<string,string>>;
  readonly targetUrl: URL;
  readonly dest: ResolvedComfyDestination;
  readonly clientId: string;
  readonly connectTimeoutMs: number;
  readonly tlsCa?: string | Buffer | ReadonlyArray<string | Buffer>;
  readonly onEvent: (event: ComfyWsMessageEvent) => void;
  readonly onClose?: () => void;
  readonly onError?: (err: Error) => void;
}): Promise<ComfyWsSession> {
  const isWss = params.targetUrl.protocol === 'wss:';
  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`).digest('base64');
  const tlsServername = net.isIP(params.dest.hostname) === 0 ? params.dest.hostname : undefined;

  const requestOpts: https.RequestOptions = {
    protocol: isWss ? 'https:' : 'http:',
    hostname: params.dest.hostname,
    port: params.dest.port,
    path: `${params.targetUrl.pathname}${params.targetUrl.search}`,
    method: 'GET',
    headers: {
      ...params.authHeaders,
      Host: params.targetUrl.host,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': '13',
    },
    lookup: buildPinnedLookupFn(params.dest),
    ...(isWss
      ? {
          rejectUnauthorized: true,
          ...(tlsServername ? { servername: tlsServername } : {}),
          ...(params.tlsCa ? { ca: params.tlsCa as string | Buffer | Array<string | Buffer> } : {}),
        }
      : {}),
  };

  let closedByCaller = false;
  let closeNotified = false;
  let upgradedSocket: net.Socket | null = null;
  let peerAddress: string | undefined;

  const notifyClose = (): void => {
    if (closeNotified) return;
    closeNotified = true;
    params.onClose?.();
  };

  let rxBuffer: Buffer = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;

  const dispatchDataFrame = (opcode: number, payload: Buffer): void => {
    if (opcode === 0x1) {
      const decoded = parseComfyJsonFrame(payload.toString('utf8'));
      if (decoded) params.onEvent(decoded);
    } else if (opcode === 0x2) {
      const preview = parseComfyBinaryFrame(payload);
      if (preview) {
        params.onEvent({ kind: 'preview_binary', preview });
      }
    }
  };

  const pumpFrames = (chunk: Buffer, socket: net.Socket): void => {
    if (chunk.length > 0) {
      rxBuffer = rxBuffer.length > 0 ? Buffer.concat([rxBuffer, chunk]) : chunk;
    }
    while (rxBuffer.length >= 2) {
      const b0 = rxBuffer[0]!;
      const b1 = rxBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuffer.length < 4) return;
        payloadLen = rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuffer.length < 10) return;
        const bigLen = rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          socket.destroy(new Error('ComfyUI WebSocket frame exceeded safety limit'));
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        socket.destroy(new Error('ComfyUI WebSocket frame exceeded safety limit'));
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (rxBuffer.length < totalFrameLen) return;

      let payload = Buffer.from(rxBuffer.subarray(offset + maskLen, totalFrameLen));
      if (masked) {
        const maskKey = rxBuffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ maskKey[i & 3]!;
        }
      }
      rxBuffer = rxBuffer.subarray(totalFrameLen);

      if (opcode === 0x8) {
        writeMaskedWsControlFrame(socket, 0x8, payload.subarray(0, 2));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        writeMaskedWsControlFrame(socket, 0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          dispatchDataFrame(opcode, payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === 0x0 && fragOpcode !== 0) {
        fragBytes += payload.length;
        if (fragBytes > MAX_WS_FRAME_BYTES) {
          socket.destroy(new Error('ComfyUI WebSocket fragmented message exceeded safety limit'));
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          dispatchDataFrame(op, full);
        }
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const req = (isWss ? https.request : http.request)(requestOpts);

    const failHandshake = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        req.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      failHandshake(new Error(`ComfyUI WebSocket handshake timed out after ${params.connectTimeoutMs}ms`));
    }, params.connectTimeoutMs);

    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      if (status >= 300 && status < 400) {
        failHandshake(
          new EnvSecurityError(
            'E_ENV_REDIRECT_BLOCKED',
            403,
            `ComfyUI WebSocket 握手返回重定向（HTTP ${status}），已拒绝跟随。`,
          ),
        );
        return;
      }
      failHandshake(new Error(`ComfyUI WebSocket upgrade rejected with HTTP ${status}`));
    });

    req.on('upgrade', (res, socket, head) => {
      const acceptHeader = res.headers['sec-websocket-accept'];
      const upgradeHeader = String(res.headers.upgrade ?? '').toLowerCase();
      if (
        res.statusCode !== 101 ||
        upgradeHeader !== 'websocket' ||
        acceptHeader !== expectedAccept
      ) {
        socket.destroy();
        failHandshake(new Error('ComfyUI WebSocket handshake failed Sec-WebSocket-Accept validation'));
        return;
      }
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      upgradedSocket = socket;
      peerAddress = socket.remoteAddress || params.dest.pinnedIp;

      socket.on('data', (chunk: Buffer) => {
        pumpFrames(chunk, socket);
      });
      socket.on('close', () => {
        notifyClose();
      });
      socket.on('error', (err) => {
        if (!closedByCaller) {
          params.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      });

      if (head && head.length > 0) {
        pumpFrames(head, socket);
      }
      resolve();
    });

    req.on('error', (err) => {
      failHandshake(err instanceof Error ? err : new Error(String(err)));
    });

    req.end();
  });

  return {
    clientId: params.clientId,
    wsUrl: params.targetUrl.toString(),
    ...(peerAddress ? { connectedPeerAddress: peerAddress } : {}),
    get isOpen(): boolean {
      return !closedByCaller && Boolean(upgradedSocket && !upgradedSocket.destroyed);
    },
    close(): void {
      if (closedByCaller) return;
      closedByCaller = true;
      if (upgradedSocket && !upgradedSocket.destroyed) {
        writeMaskedWsControlFrame(upgradedSocket, 0x8, Buffer.alloc(0));
        upgradedSocket.end();
        upgradedSocket.destroy();
      }
      notifyClose();
    },
  };
}

async function sendPinnedNodeComfyHttpRequest(params: {
  readonly targetUrl: URL;
  readonly dest: ResolvedComfyDestination;
  readonly method: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array | Buffer;
  readonly signal?: AbortSignal;
  readonly tlsCa?: string | Buffer | ReadonlyArray<string | Buffer>;
}): Promise<Response> {
  if (params.signal?.aborted) {
    throw params.signal.reason ?? new Error('Aborted');
  }

  const isHttps = params.targetUrl.protocol === 'https:';
  const bodyBuf =
    params.body === undefined
      ? undefined
      : typeof params.body === 'string'
        ? Buffer.from(params.body, 'utf8')
        : Buffer.from(params.body);

  const reqHeaders: Record<string, string> = { ...(params.headers ?? {}) };
  const hasHost = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host');
  if (!hasHost) {
    reqHeaders.host = params.targetUrl.host;
  }
  const hasContentLength = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length');
  if (bodyBuf && !hasContentLength) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  const requestOpts: https.RequestOptions = {
    protocol: params.targetUrl.protocol,
    hostname: params.dest.hostname,
    port: params.dest.port,
    path: `${params.targetUrl.pathname}${params.targetUrl.search}`,
    method: params.method,
    headers: reqHeaders,
    // W3R-05: Disable shared globalAgent keep-alive pooling so consecutive requests for the same
    // authority can NEVER reuse an idle socket bound to a previously approved IP address!
    agent: false,
    lookup: buildPinnedLookupFn(params.dest),
    ...(isHttps
      ? {
          rejectUnauthorized: true,
          ...(net.isIP(params.dest.hostname) === 0 ? { servername: params.dest.hostname } : {}),
          ...(params.tlsCa ? { ca: params.tlsCa as string | Buffer | Array<string | Buffer> } : {}),
        }
      : {}),
  };

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;

    const cleanup = (): void => {
      params.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = (): void => {
      const reason = params.signal?.reason ?? new Error('Aborted');
      req?.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      fail(reason);
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    req = (isHttps ? https.request : http.request)(requestOpts, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        fail(
          new EnvSecurityError(
            'E_ENV_REDIRECT_BLOCKED',
            403,
            `ComfyUI 端点返回重定向（HTTP ${status}），已拒绝跟随。`,
          ),
        );
        return;
      }

      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      res.on('error', (err) => fail(err));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const headers = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) {
            for (const item of val) headers.append(key, item);
          } else {
            headers.set(key, val);
          }
        }
        const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;
        const payload = nullBodyStatus ? null : Buffer.concat(chunks);
        resolve(
          new Response(payload, {
            status,
            statusText: res.statusMessage ?? '',
            headers,
          }),
        );
      });
    });

    req.on('error', (err) => fail(err));
    if (bodyBuf) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * Protocol-accurate HTTP + WebSocket client for ComfyUI Desktop v0.42.1 and Rx9070XtSimulator.
 */
export class ComfyClient {
  private readonly getAuthHeaders?: ComfyClientOptions['getAuthHeaders'];
  private readonly getBaseUrlFn: () => string;
  private readonly getTrustedRemoteOriginsFn?: () => ReadonlySet<string>;
  private readonly dnsLookupFn?: DnsLookupFn;
  private readonly defaultTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly hasCustomFetchImpl: boolean;
  private readonly pinnedHttpTransport?: ComfyPinnedHttpTransport;
  private readonly tlsCa?: string | Buffer | ReadonlyArray<string | Buffer>;

  constructor(options: ComfyClientOptions) {
    this.getAuthHeaders = options.getAuthHeaders;
    this.getBaseUrlFn = options.getBaseUrl;
    if (options.getTrustedRemoteOrigins) {
      this.getTrustedRemoteOriginsFn = options.getTrustedRemoteOrigins;
    }
    if (options.dnsLookup) {
      this.dnsLookupFn = options.dnsLookup;
    }
    this.defaultTimeoutMs = Math.max(250, options.defaultTimeoutMs ?? 10_000);
    this.hasCustomFetchImpl = Boolean(options.fetchImpl);
    this.fetchFn = options.fetchImpl ?? fetch;
    if (options.pinnedHttpTransport) {
      this.pinnedHttpTransport = options.pinnedHttpTransport;
    }
    if (options.tlsCa) {
      this.tlsCa = options.tlsCa;
    }
  }

  get baseUrl(): string {
    return normalizeBaseUrl(this.getBaseUrlFn());
  }

  private async resolveValidatedDestination(): Promise<ResolvedComfyDestination> {
    const trustedRemoteOrigins = this.getTrustedRemoteOriginsFn?.();
    return await resolveAndValidateComfyDestination(this.baseUrl, {
      ...(trustedRemoteOrigins ? { trustedRemoteOrigins } : {}),
      ...(this.dnsLookupFn ? { dnsLookup: this.dnsLookupFn } : {}),
    });
  }

  private async sendComfyRequest(
    pathAndQuery: string,
    init: {
      readonly method: string;
      readonly headers?: Record<string, string>;
      readonly body?: string | Uint8Array | Buffer;
      readonly signal?: AbortSignal;
    },
  ): Promise<Response> {
    const authHeaders = this.getAuthHeaders?.();
    const dest = await this.resolveValidatedDestination();
    const targetUrl = new URL(pathAndQuery, `${dest.origin}/`);
    if (targetUrl.origin !== dest.origin) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_BASE_URL',
        403,
        `ComfyUI 请求路径试图偏离已核验源（${dest.origin}），已拒绝。`,
      );
    }

    const reqHeaders: Record<string, string> = { ...init.headers, ...authHeaders };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
      reqHeaders.host = targetUrl.host;
    }
    const tlsServername =
      targetUrl.protocol === 'https:' && net.isIP(dest.hostname) === 0 ? dest.hostname : undefined;

    let resp: Response;
    if (this.pinnedHttpTransport) {
      resp = await this.pinnedHttpTransport({
        targetUrl,
        dest,
        method: init.method,
        headers: reqHeaders,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        ...(tlsServername ? { tlsServername } : {}),
      });
    } else if (this.hasCustomFetchImpl) {
      // W3R-05: A plain Fetch API implementation cannot bind socket IP lookup + TLS SNI for domain names.
      // Permit legacy `fetchImpl` ONLY when hostname is already an IP literal matching `dest.pinnedIp`!
      if (net.isIP(dest.hostname) === 0) {
        throw new EnvSecurityError(
          'E_ENV_UNPINNED_TRANSPORT',
          403,
          `自定义 fetchImpl 无法对域名端点「${dest.hostname}」强制绑定已核验 IP（${dest.pinnedIp}）与 TLS 身份校验，已拒绝未钉扎传输；请改用默认钉扎传输或 pinnedHttpTransport。`,
        );
      }
      resp = await this.fetchFn(targetUrl.toString(), {
        method: init.method,
        headers: reqHeaders,
        ...(init.body !== undefined ? { body: init.body as BodyInit } : {}),
        redirect: 'manual',
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } else {
      resp = await sendPinnedNodeComfyHttpRequest({
        targetUrl,
        dest,
        method: init.method,
        headers: reqHeaders,
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        ...(this.tlsCa ? { tlsCa: this.tlsCa } : {}),
      });
    }

    if (
      (resp.status >= 300 && resp.status < 400) ||
      resp.type === 'opaqueredirect' ||
      resp.redirected
    ) {
      throw new EnvSecurityError(
        'E_ENV_REDIRECT_BLOCKED',
        403,
        `ComfyUI 端点返回重定向（HTTP ${resp.status}），出于防 SSRF 与防数据泄露安全策略已拒绝跟随。`,
      );
    }
    const bearer = authHeaders?.Authorization?.slice(7);
    if (bearer && pathAndQuery.split('?')[0] !== '/view' && resp.body) {
      const raw = await resp.text();
      let body = raw;
      if (raw.includes(bearer)) {
        try {
          body = JSON.stringify(JSON.parse(raw),(_key,v)=>typeof v==='string'?v.replaceAll(bearer,'[已隐藏]'):v);
        } catch { throw Error('远程响应不是合法 JSON'); }
      }
      return new Response(body,{status:resp.status,headers:resp.headers});
    }
    return resp;
  }

  async probeReady(timeoutMs = 1_500): Promise<boolean> {
    const { signal, cleanup } = createTimeoutSignal(Math.max(100, timeoutMs));
    try {
      const resp = await this.sendComfyRequest('/system_stats', {
        method: 'GET',
        signal,
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as unknown;
      return Boolean(
        data &&
          typeof data === 'object' &&
          'system' in data &&
          'devices' in data &&
          Array.isArray((data as { devices?: unknown }).devices),
      );
    } catch {
      return false;
    } finally {
      cleanup();
    }
  }

  async getRuntimeModelPaths(): Promise<ParsedExtraModelPaths | null> {
    const stats = await this.getSystemStats();
    const { baseDirectory, extraModelPaths } = extractRuntimeModelPathsFromArgv(stats.system.argv);
    if (!baseDirectory) return extraModelPaths;
    const models = path.join(baseDirectory, 'models');
    if (!(await stat(models).catch(() => null))?.isDirectory()) return extraModelPaths;
    const dirs = (...names: string[]) => names.map(name => path.join(models, name));
    return mergeParsedExtraModelPaths([extraModelPaths, {
      configPath: baseDirectory, allRoots: [models], checkpointsDirs: dirs('checkpoints'),
      unetDirs: dirs('unet', 'diffusion_models'), clipDirs: dirs('clip', 'text_encoders'),
      vaeDirs: dirs('vae'), lorasDirs: dirs('loras'), upscaleModelsDirs: dirs('upscale_models'),
      controlnetDirs: dirs('controlnet'),
    }]);
  }

  async getSystemStats(signal?: AbortSignal): Promise<ComfySystemStatsPayload> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, signal);
    try {
      const resp = await this.sendComfyRequest('/system_stats', {
        method: 'GET',
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`GET /system_stats failed with HTTP ${resp.status}`);
      }
      return (await resp.json()) as ComfySystemStatsPayload;
    } finally {
      cleanup();
    }
  }

  async getObjectInfo(nodeClass?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, signal);
    try {
      const suffix = nodeClass ? `/object_info/${encodeURIComponent(nodeClass)}` : '/object_info';
      const resp = await this.sendComfyRequest(suffix, {
        method: 'GET',
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`GET ${suffix} failed with HTTP ${resp.status}`);
      }
      return (await resp.json()) as Record<string, unknown>;
    } finally {
      cleanup();
    }
  }

  /**
   * R2-06: Queries an external ComfyUI backend for verifiable entity identity (SHA-256 / resolvedPath / dev+ino)
   * of a pinned LoRA filename. Standard ComfyUI backends that do not implement this endpoint return 404 -> `null`,
   * causing `QueueScheduler` to fail closed rather than blindly trusting a same-name relative path.
   */
  async getLoraEntityIdentity(
    loraName: string,
    signal?: AbortSignal,
  ): Promise<ExternalLoraIdentityProof | null> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, signal);
    try {
      const suffix = `/comfy_scratch/lora_identity?name=${encodeURIComponent(loraName)}`;
      const resp = await this.sendComfyRequest(suffix, {
        method: 'GET',
        signal: merged,
      });
      if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        return null;
      }
      if (!resp.ok) {
        throw new Error(`GET ${suffix} failed with HTTP ${resp.status}`);
      }
      const parsed = (await resp.json()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      return {
        ...(typeof rec.loraName === 'string' ? { loraName: rec.loraName } : {}),
        ...(typeof rec.sha256 === 'string' ? { sha256: rec.sha256 } : {}),
        ...(typeof rec.resolvedPath === 'string' ? { resolvedPath: rec.resolvedPath } : {}),
        ...(typeof rec.dev === 'string' || typeof rec.dev === 'number' || typeof rec.dev === 'bigint'
          ? { dev: rec.dev }
          : {}),
        ...(typeof rec.ino === 'string' || typeof rec.ino === 'number' || typeof rec.ino === 'bigint'
          ? { ino: rec.ino }
          : {}),
      };
    } finally {
      cleanup();
    }
  }

  async submitPrompt(params: {
    readonly prompt: ComfyPromptGraph;
    readonly clientId: string;
    readonly promptId?: string;
    readonly extraData?: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly promptId: string;
    readonly number: number;
    readonly nodeErrors: Record<string, unknown>;
  }> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, params.signal);
    try {
      const payload: Record<string, unknown> = {
        prompt: params.prompt,
        client_id: params.clientId,
      };
      if (params.promptId) payload.prompt_id = params.promptId;
      if (params.extraData) payload.extra_data = params.extraData;

      const resp = await this.sendComfyRequest('/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: merged,
      });

      const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!resp.ok) {
        let msg: string;
        if (typeof parsed.error === 'string') {
          msg = parsed.error;
        } else if (parsed.error && typeof parsed.error === 'object') {
          const errDetail = JSON.stringify(parsed.error);
          const nodeErrDetail =
            parsed.node_errors && typeof parsed.node_errors === 'object'
              ? ` | node_errors=${JSON.stringify(parsed.node_errors)}`
              : '';
          msg = `POST /prompt failed with HTTP ${resp.status}: ${errDetail}${nodeErrDetail}`;
        } else {
          msg = `POST /prompt failed with HTTP ${resp.status}`;
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw new ComfyPromptRejectedError(msg, resp.status);
        }
        throw new Error(msg);
      }

      const nodeErrors =
        parsed.node_errors && typeof parsed.node_errors === 'object'
          ? (parsed.node_errors as Record<string, unknown>)
          : {};
      if (Object.keys(nodeErrors).length > 0) {
        throw new ComfyPromptRejectedError(
          `ComfyUI rejected prompt with node_errors: ${JSON.stringify(nodeErrors)}`,
          400,
        );
      }
      const promptId = typeof parsed.prompt_id === 'string' ? parsed.prompt_id : '';
      if (!promptId) {
        throw new Error('POST /prompt response missing prompt_id');
      }
      return {
        promptId,
        number: typeof parsed.number === 'number' ? parsed.number : 0,
        nodeErrors,
      };
    } finally {
      cleanup();
    }
  }

  async getQueue(signal?: AbortSignal): Promise<{
    readonly queueRunning: readonly unknown[];
    readonly queuePending: readonly unknown[];
  }> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, signal);
    try {
      const resp = await this.sendComfyRequest('/queue', {
        method: 'GET',
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`GET /queue failed with HTTP ${resp.status}`);
      }
      const raw = (await resp.json()) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('GET /queue returned invalid non-object JSON payload');
      }
      const data = raw as Record<string, unknown>;
      if (!Array.isArray(data.queue_running) || !Array.isArray(data.queue_pending)) {
        throw new Error('GET /queue payload missing required queue_running/queue_pending arrays');
      }
      if (
        !data.queue_running.every((item) => isValidComfyQueueEntry(item)) ||
        !data.queue_pending.every((item) => isValidComfyQueueEntry(item))
      ) {
        throw new Error('GET /queue payload contains malformed queue entry');
      }
      return {
        queueRunning: data.queue_running,
        queuePending: data.queue_pending,
      };
    } finally {
      cleanup();
    }
  }

  async getHistory(
    promptId: string,
    signal?: AbortSignal,
  ): Promise<ComfyPromptHistoryEntry | null> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, signal);
    try {
      const resp = await this.sendComfyRequest(
        `/history/${encodeURIComponent(promptId)}`,
        {
          method: 'GET',
          signal: merged,
        },
      );
      if (!resp.ok) {
        throw new Error(`GET /history failed with HTTP ${resp.status}`);
      }
      const rawMap = (await resp.json()) as unknown;
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
        throw new Error('GET /history returned invalid non-object JSON payload');
      }
      const map = rawMap as Record<string, unknown>;
      const proto = Object.getPrototypeOf(map);
      if (proto !== Object.prototype && proto !== null) {
        throw new Error('GET /history returned a non-plain map');
      }
      const keys = Object.keys(map);
      if (keys.length === 0) {
        return null;
      }
      if (keys.length !== 1 || !Object.prototype.hasOwnProperty.call(map, promptId) || map[promptId] === undefined) {
        throw new Error(`GET /history/${promptId} returned unexpected top-level keys`);
      }
      const rawEntry = map[promptId];
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new Error(`GET /history/${promptId} returned malformed entry`);
      }
      const rec = rawEntry as Record<string, unknown>;
      if (!rec.status || typeof rec.status !== 'object' || Array.isArray(rec.status)) {
        throw new Error(`GET /history/${promptId} missing required status object`);
      }
      const statusObj = rec.status as Record<string, unknown>;
      if (
        typeof statusObj.status_str !== 'string' ||
        statusObj.status_str.length === 0 ||
        statusObj.status_str !== statusObj.status_str.trim() ||
        typeof statusObj.completed !== 'boolean'
      ) {
        throw new Error(`GET /history/${promptId} contains incomplete or unverified status fields`);
      }
      if (!rec.outputs || typeof rec.outputs !== 'object' || Array.isArray(rec.outputs)) {
        throw new Error(`GET /history/${promptId} missing required outputs object`);
      }
      const outputsObj = rec.outputs as Record<string, unknown>;
      const normalizedOutputs: Record<string, { readonly images?: readonly ComfyOutputImageRef[] }> =
        {};
      for (const [nodeId, outVal] of Object.entries(outputsObj)) {
        if (!outVal || typeof outVal !== 'object' || Array.isArray(outVal)) {
          throw new Error(`GET /history/${promptId} contains malformed output node ${nodeId}`);
        }
        normalizedOutputs[nodeId] = {
          images: normalizeImageList((outVal as Record<string, unknown>).images),
        };
      }
      const candidate: ComfyPromptHistoryEntry = {
        status: {
          status_str: statusObj.status_str,
          completed: statusObj.completed,
          ...(Array.isArray(statusObj.messages) ? { messages: statusObj.messages } : {}),
        },
        outputs: normalizedOutputs,
      };
      if (!isConfirmedTerminalHistoryEntry(candidate)) {
        throw new Error(
          `GET /history/${promptId} entry is not in a confirmed terminal state (status_str=${JSON.stringify(statusObj.status_str)}, completed=${String(statusObj.completed)})`,
        );
      }
      return candidate;
    } finally {
      cleanup();
    }
  }

  async fetchOutputImage(params: {
    readonly filename: string;
    readonly subfolder?: string;
    readonly type?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytes: Buffer; readonly contentType: string }> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, params.signal);
    try {
      const paramsQs = new URLSearchParams();
      paramsQs.set('filename', params.filename);
      if (params.subfolder) paramsQs.set('subfolder', params.subfolder);
      paramsQs.set('type', params.type ?? 'output');
      const resp = await this.sendComfyRequest(`/view?${paramsQs.toString()}`, {
        method: 'GET',
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`GET /view failed with HTTP ${resp.status}`);
      }
      const bytes = Buffer.from(await resp.arrayBuffer());
      return {
        bytes,
        contentType: resp.headers.get('content-type') ?? 'image/png',
      };
    } finally {
      cleanup();
    }
  }

  /**
   * R1-07: Uploads an immutable verified input image/mask directly to ComfyUI `POST /upload/image`
   * (`overwrite: 'false'`) when targeting an external unmanaged ComfyUI instance.
   */
  async uploadInputImage(params: {
    readonly filename: string;
    readonly subfolder?: string;
    readonly bytes: Buffer;
    readonly mimeType?: string;
    readonly overwrite?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly name: string; readonly subfolder: string; readonly type: string }> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, params.signal);
    try {
      const boundary = `----DshComfyScratchBoundary${Math.random().toString(16).slice(2)}`;
      const subfolder = params.subfolder ?? '';
      const overwriteStr = params.overwrite === true ? 'true' : 'false';
      const mime = params.mimeType ?? 'image/png';
      const safeName = params.filename.replace(/["\r\n]/g, '_');

      const parts: Buffer[] = [
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n`,
          'utf8',
        ),
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\n${subfolder}\r\n`,
          'utf8',
        ),
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\n${overwriteStr}\r\n`,
          'utf8',
        ),
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
          'utf8',
        ),
        params.bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
      ];

      const resp = await this.sendComfyRequest('/upload/image', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: new Uint8Array(Buffer.concat(parts)),
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`POST /upload/image failed with HTTP ${resp.status}`);
      }
      let parsedJson: unknown;
      try {
        parsedJson = await resp.json();
      } catch (err) {
        throw new Error(
          `POST /upload/image returned invalid JSON receipt: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return validateUploadedInputImageReceipt(parsedJson);
    } finally {
      cleanup();
    }
  }

  /**
   * Auto-Purge VRAM & system RAM/pagefile cache (`POST /free`).
   */
  async teardownGateway(signal?:AbortSignal) {
    const timed = createTimeoutSignal(this.defaultTimeoutMs,signal);
    try {
      const resp = await this.sendComfyRequest('/comfy-scratch-gateway/teardown',{ method:'POST',signal:timed.signal });
      if (resp.status === 404) return false;
      if (!resp.ok) throw Error('云端停机失败，请手动关闭实例');
      return true;
    } finally { timed.cleanup(); }
  }

  async freeMemory(options?: {
    readonly unloadModels?: boolean;
    readonly freeMemory?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const { signal: merged, cleanup } = createTimeoutSignal(this.defaultTimeoutMs, options?.signal);
    try {
      const resp = await this.sendComfyRequest('/free', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          unload_models: options?.unloadModels ?? true,
          free_memory: options?.freeMemory ?? true,
        }),
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`POST /free failed with HTTP ${resp.status}`);
      }
    } finally {
      cleanup();
    }
  }

  /**
   * Sends `POST /interrupt` for healthy user-initiated cancellation only.
   * R1-10: Accepts `{ promptId }` and forwards `{ prompt_id }` so delayed interrupts never cancel a later job.
   * Note: Silent deadlocks on RX 9070 XT MUST NOT rely on `/interrupt` (Watchdog uses hard kill).
   */
  async interrupt(
    optionsOrSignal?:
      | AbortSignal
      | { readonly promptId?: string; readonly signal?: AbortSignal },
  ): Promise<void> {
    const isSignal =
      optionsOrSignal !== undefined &&
      typeof (optionsOrSignal as AbortSignal).aborted === 'boolean';
    const promptId = isSignal
      ? undefined
      : (optionsOrSignal as { readonly promptId?: string } | undefined)?.promptId;
    const externalSignal = isSignal
      ? (optionsOrSignal as AbortSignal)
      : (optionsOrSignal as { readonly signal?: AbortSignal } | undefined)?.signal;

    const { signal: merged, cleanup } = createTimeoutSignal(2_500, externalSignal);
    try {
      const hasPromptId = typeof promptId === 'string' && promptId.trim().length > 0;
      const resp = await this.sendComfyRequest('/interrupt', {
        method: 'POST',
        ...(hasPromptId
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ prompt_id: promptId.trim() }),
            }
          : {}),
        signal: merged,
      });
      if (!resp.ok) {
        throw new Error(`POST /interrupt failed with HTTP ${resp.status}`);
      }
    } finally {
      cleanup();
    }
  }

  async connectWs(params: {
    readonly clientId: string;
    readonly connectTimeoutMs?: number;
    readonly onEvent: (event: ComfyWsMessageEvent) => void;
    readonly onClose?: () => void;
    readonly onError?: (err: Error) => void;
  }): Promise<ComfyWsSession> {
    const authHeaders = this.getAuthHeaders?.();
    const dest = await this.resolveValidatedDestination();
    const wsUrl = deriveComfyWsUrl(dest.origin, params.clientId);
    const targetUrl = new URL(wsUrl);
    const connectTimeoutMs = Math.max(250, params.connectTimeoutMs ?? 5_000);
    return await connectPinnedNodeWebSocket({
      authHeaders,
      targetUrl,
      dest,
      clientId: params.clientId,
      connectTimeoutMs,
      ...(this.tlsCa ? { tlsCa: this.tlsCa } : {}),
      onEvent:event=>{
        const secret=authHeaders?.Authorization?.slice(7);
        if (secret && event.kind!=='preview_binary' && JSON.stringify(event).includes(secret)) return;
        params.onEvent(event);
      },
      ...(params.onClose ? { onClose: params.onClose } : {}),
      ...(params.onError ? { onError: params.onError } : {}),
    });
  }

  async discoverModels(
    sharedDir: string,
    options?: {
      readonly queryObjectInfo?: boolean;
      readonly comfyCodeDir?: string;
      readonly extraModelPaths?: ParsedExtraModelPaths | null;
    },
  ): Promise<SharedModelsCatalog> {
    const diskCatalog = await scanMergedModelsCatalog(sharedDir, {
      ...(options?.comfyCodeDir ? { comfyCodeDir: options.comfyCodeDir } : {}),
      ...(options?.extraModelPaths !== undefined
        ? { extraModelPaths: options.extraModelPaths }
        : {}),
    });
    if (!options?.queryObjectInfo) {
      return diskCatalog;
    }
    try {
      const objectInfo = await this.getObjectInfo();
      const remoteCatalog = extractModelsFromObjectInfo(objectInfo, diskCatalog.sharedRoot);
      return {
        sharedRoot: diskCatalog.sharedRoot,
        directoryExists: diskCatalog.directoryExists,
        unetModels: dedupeSorted([diskCatalog.unetModels, remoteCatalog.unetModels]),
        clipModels: dedupeSorted([diskCatalog.clipModels, remoteCatalog.clipModels]),
        vaeModels: dedupeSorted([diskCatalog.vaeModels, remoteCatalog.vaeModels]),
        checkpoints: dedupeSorted([diskCatalog.checkpoints, remoteCatalog.checkpoints]),
        loras: dedupeSorted([diskCatalog.loras, remoteCatalog.loras]),
        upscaleModels: dedupeSorted([diskCatalog.upscaleModels, remoteCatalog.upscaleModels]),
        clipVisionModels: dedupeSorted([diskCatalog.clipVisionModels ?? [], remoteCatalog.clipVisionModels ?? []]),
        ipadapterModels: dedupeSorted([diskCatalog.ipadapterModels ?? [], remoteCatalog.ipadapterModels ?? []]),
        controlnetModels: dedupeSorted([
          diskCatalog.controlnetModels,
          remoteCatalog.controlnetModels,
        ]),
      };
    } catch {
      return diskCatalog;
    }
  }
}

export function isConfirmedTerminalHistoryEntry(
  entry: unknown,
): entry is ComfyPromptHistoryEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const rec = entry as Record<string, unknown>;
  if (
    !rec.status ||
    typeof rec.status !== 'object' ||
    Array.isArray(rec.status) ||
    !rec.outputs ||
    typeof rec.outputs !== 'object' ||
    Array.isArray(rec.outputs)
  ) {
    return false;
  }
  const status = rec.status as Record<string, unknown>;
  if (
    typeof status.status_str !== 'string' ||
    status.status_str.length === 0 ||
    status.status_str !== status.status_str.trim() ||
    typeof status.completed !== 'boolean'
  ) {
    return false;
  }
  if (status.status_str === 'success') {
    return status.completed === true;
  }
  return (
    status.status_str === 'error' ||
    status.status_str === 'interrupted' ||
    status.status_str === 'cancelled'
  );
}

const UPLOAD_RECEIPT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN32_FORBIDDEN_SEGMENT_CHAR_RE = /[<>:"/\\|?*]/;
/**
 * Complete Windows reserved DOS/Win32 device stems per Microsoft Naming Conventions:
 * `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `CLOCK$`, plus `COM0`..`COM9`,
 * `LPT0`..`LPT9`, and Latin-1 superscript digit variants `COM¹` (`\u00b9`), `COM²` (`\u00b2`),
 * `COM³` (`\u00b3`), `LPT¹`, `LPT²`, `LPT³` (with or without extensions or trailing spaces/dots before `.`).
 */
const WINDOWS_RESERVED_DEVICE_STEM_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9\u00b2\u00b3\u00b9])$/iu;
const COMFY_ANNOTATED_PATH_SUFFIX_RE = /\[(?:input|output|temp)\]\s*$/i;

export function isValidComfyQueueEntry(entry: unknown): boolean {
  return (
    Array.isArray(entry) &&
    entry.length >= 2 &&
    typeof entry[1] === 'string' &&
    entry[1].length > 0 &&
    entry[1] === entry[1].trim() &&
    !UPLOAD_RECEIPT_CONTROL_CHAR_RE.test(entry[1])
  );
}

function isValidRelativeUploadSegment(
  seg: string,
  options?: { readonly disallowDoubleDotSubstring?: boolean },
): boolean {
  if (
    typeof seg !== 'string' ||
    seg.length === 0 ||
    seg !== seg.trim() ||
    UPLOAD_RECEIPT_CONTROL_CHAR_RE.test(seg) ||
    WIN32_FORBIDDEN_SEGMENT_CHAR_RE.test(seg) ||
    seg === '.' ||
    seg === '..' ||
    seg.endsWith('.') ||
    seg.endsWith(' ') ||
    (options?.disallowDoubleDotSubstring === true && seg.includes('..')) ||
    COMFY_ANNOTATED_PATH_SUFFIX_RE.test(seg)
  ) {
    return false;
  }
  const stemBeforeExt = (seg.split('.')[0] ?? '').replace(/[\s.]+$/u, '');
  if (WINDOWS_RESERVED_DEVICE_STEM_RE.test(stemBeforeExt)) {
    return false;
  }
  return true;
}

/**
 * R1-07 P0: Strictly validates the server receipt from `POST /upload/image` with ZERO fallback
 * to client-requested filenames/subfolders and ZERO lossy path rewriting (rejecting absolute paths,
 * Windows drive letters/ADS `:`, UNC/backslashes, leading/trailing slashes or whitespace, trailing dots,
 * complete Windows reserved device names including superscript `¹²³` variants, and ComfyUI
 * `[output]`/`[temp]` annotations BEFORE constructing node bindings).
 */
export function validateUploadedInputImageReceipt(raw: unknown): {
  readonly name: string;
  readonly subfolder: string;
  readonly type: 'input';
  readonly relativeInputPath: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('POST /upload/image receipt must be a JSON object');
  }
  const data = raw as Record<string, unknown>;
  if (
    typeof data.name !== 'string' ||
    path.posix.isAbsolute(data.name) ||
    path.win32.isAbsolute(data.name) ||
    !isValidRelativeUploadSegment(data.name, { disallowDoubleDotSubstring: true })
  ) {
    throw new Error(
      `POST /upload/image receipt missing valid unambiguous leaf 'name' (got ${JSON.stringify(data.name)})`,
    );
  }

  if (typeof data.subfolder !== 'string' || UPLOAD_RECEIPT_CONTROL_CHAR_RE.test(data.subfolder)) {
    throw new Error(
      `POST /upload/image receipt missing valid string 'subfolder' (got ${JSON.stringify(data.subfolder)})`,
    );
  }

  if (data.subfolder.length > 0) {
    if (
      data.subfolder !== data.subfolder.trim() ||
      data.subfolder.startsWith('/') ||
      data.subfolder.endsWith('/') ||
      data.subfolder.includes('//') ||
      data.subfolder.includes('\\') ||
      data.subfolder.includes(':') ||
      path.posix.isAbsolute(data.subfolder) ||
      path.win32.isAbsolute(data.subfolder)
    ) {
      throw new Error(
        `POST /upload/image receipt contains non-relative or ambiguous 'subfolder': ${JSON.stringify(data.subfolder)}`,
      );
    }
    const segments = data.subfolder.split('/');
    if (!segments.every((seg) => isValidRelativeUploadSegment(seg))) {
      throw new Error(
        `POST /upload/image receipt contains unsafe 'subfolder': ${JSON.stringify(data.subfolder)}`,
      );
    }
  }

  if (data.type !== 'input') {
    throw new Error(
      `POST /upload/image receipt must confirm exact type='input' (got ${JSON.stringify(data.type)})`,
    );
  }

  const relativeInputPath = data.subfolder.length > 0 ? `${data.subfolder}/${data.name}` : data.name;
  return {
    name: data.name,
    subfolder: data.subfolder,
    type: 'input',
    relativeInputPath,
  };
}
