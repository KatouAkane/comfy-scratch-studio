import { BLOCK_CATALOG } from '../shared/index.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../compiler/index.js';
import type {
  CompileOutput,
  ExecutionGateMode,
  ModelArch,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  TrainingApprovalTicket,
  TrainingArtifactRecord,
  TrainingCaptionStyle,
  TrainingCloudCostEstimate,
  TrainingCloudProviderId,
  TrainingDatasetImage,
  TrainingDatasetSourceKind,
  TrainingJobStatus,
  TrainingLocalRiskPrecheck,
  TrainingSessionSnapshot,
} from '../shared/index.js';
import type { ComfyClient } from './comfy-client.js';
import {
  assertSafetensorsFilename,
  mountLoraIntoWorkspace,
  verifySafetensorsFile,
} from './lora-hub.js';
import {
  assertOutboundUrlAllowed,
  atomicReplaceFileWithBackup,
  DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS,
  DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
  DownloadSizeLimitError,
  DownloadTimeoutError,
  getCommittedWeightRecord,
  OutboundAddressBlockedError,
  PathBoundaryViolationError,
  performSafeHttpRequest,
  readFileWithinRealRoot,
  readSafeStreamToBuffer,
  recordCommittedWeightFile,
  resolveRealPathWithinRoot,
  sniffSafeRasterImage,
  streamDownloadToPartFile,
  subscribeCommittedWeights,
  type AtomicReplaceFsOps,
  type DnsLookupFn,
  type OutboundPolicy,
} from './network-security.js';

export const RX9070XT_VRAM_BYTES = 17_093_969_920; // 15.92 GB measured (gfx1201 Navi 48)
export const WINDOWS_PAGEFILE_BYTES = 9_341_553_868; // ~8.7 GB measured Windows pagefile
export const KREA2_BASE_FOOTPRINT_BYTES = 18_715_320_320; // 17.43 GiB (UNet + Qwen3VL + VAE)
export const ILLUSTRIOUS_BASE_FOOTPRINT_BYTES = 7_451_767_603; // ~6.94 GiB SDXL
export const RECOMMENDED_MIN_DATASET_IMAGES = 20;
export const RECOMMENDED_MAX_DATASET_IMAGES = 40;
export const DEFAULT_TRAINING_TICKET_TTL_MS = 30 * 60_000;
export const DEFAULT_CLOUD_POLL_INTERVAL_MS = 350;
export const DEFAULT_TRAINER_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_TRAINER_DOWNLOAD_TIMEOUT_MS = 180_000;
export const DEFAULT_TRAINER_CANCEL_TIMEOUT_MS = 8_000;
export const MAX_LOCAL_DROP_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_SESSION_DATASET_IMAGES = 80;
export const DEFAULT_DATASET_UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB per binary PUT chunk (R1-14)

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export type TrainerHubErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'INVALID_INPUT'
  | 'DATASET_EMPTY'
  | 'GRID_NOT_CONFIRMED'
  | 'MANUAL_APPROVAL_REQUIRED'
  | 'INVALID_CONFIRMATION_TOKEN'
  | 'TICKET_EXPIRED'
  | 'LOCAL_RISK_ACK_REQUIRED'
  | 'TRAINING_ALREADY_RUNNING'
  | 'CLOUD_ENDPOINT_UNAVAILABLE'
  | 'OUTBOUND_BLOCKED'
  | 'REMOTE_CANCEL_FAILED'
  | 'UNSUPPORTED_ARTIFACT_FORMAT'
  | 'INVALID_SAFETENSORS_BINARY'
  | 'ARTIFACT_SIZE_LIMIT'
  | 'CHECKSUM_MISMATCH'
  | 'ARTIFACT_NOT_READY'
  | 'ARTIFACT_SUPERSEDED'
  | 'DATASET_IO_FAILED'
  | 'PATH_TRAVERSAL';

export class TrainerHubError extends Error {
  readonly code: TrainerHubErrorCode;
  readonly status: number;

  constructor(code: TrainerHubErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'TrainerHubError';
    this.code = code;
    this.status = status;
  }
}

export interface TrainerHubSettingsView {
  readonly comfySharedDir: string;
  readonly cloudTrainerApiKey: string;
  /** Optional administrator-configured HTTPS cloud trainer gateway origin (R1-01). */
  readonly cloudTrainerBaseUrl?: string;
  readonly simulatorMode?: 'rx9070xt_twin' | 'disabled';
}

export interface DatasetFsOps {
  readonly writeCaption?: (captionPath: string, content: string) => Promise<void>;
  readonly removeFile?: (filePath: string) => Promise<void>;
}

export interface TrainerHardwareBaseline {
  readonly gpuName?: string;
  readonly vramTotalBytes: number;
  readonly pagefileTotalBytes: number;
}

export interface TrainerHubOptions {
  readonly settings: TrainerHubSettingsView;
  readonly resolveSharedDir?: () => Promise<string> | string;
  readonly comfyClient?: ComfyClient;
  readonly isBackendWarm?: () => boolean;
  /** T014: Live hardware baseline resolver (reads active twin profile in simulator mode). */
  readonly getHardwareBaseline?: () => TrainerHardwareBaseline | null;
  /** Optional explicit cloud worker endpoint (e.g. RunPod/AutoDL/Modal gateway or simulator). */
  readonly cloudWorkerBaseUrl?: string;
  /** Optional lazy resolver for cloud worker endpoint (wired to TrainerCloudSimulator in twin mode). */
  readonly resolveCloudWorkerBaseUrl?: () => Promise<string | null> | string | null;
  readonly fetchImpl?: typeof fetch;
  /** Optional custom DNS resolver for outbound SSRF isolation testing (R1-03). */
  readonly dnsLookup?: DnsLookupFn;
  /** Optional explicitly allowed outbound origins for controlled test/simulator endpoints (R1-03). */
  readonly allowedOutboundOrigins?: readonly string[];
  /** Optional explicit trusted credential origin whitelist for `cloudTrainerApiKey` (R1-01). */
  readonly trustedCredentialOrigins?: readonly string[];
  /** Optional atomic replace FS hooks for deterministic `.bak` rollback testing (R1-18). */
  readonly fileOps?: AtomicReplaceFsOps;
  /** Optional dataset sidecar/file I/O hooks for deterministic disk failure testing (R1-12). */
  readonly datasetFsOps?: DatasetFsOps;
  readonly pollIntervalMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly readTimeoutMs?: number;
  readonly cancelTimeoutMs?: number;
  readonly maxArtifactBytes?: number;
  /** Optional binary chunk size in bytes for streaming dataset uploads (default 4 MiB; R1-14). */
  readonly datasetUploadChunkBytes?: number;
  readonly ticketTtlMs?: number;
  readonly now?: () => number;
  readonly onSessionUpdated?: (session: TrainingSessionSnapshot) => void;
}

export interface CreateOrUpdateTrainingSessionInput {
  readonly sessionId?: string;
  readonly title?: string;
  readonly baseArch?: Exclude<ModelArch, 'universal'>;
  readonly triggerWord?: string;
  readonly loraSlug?: string;
  readonly targetMode?: 'cloud_ai_toolkit' | 'local_rocm_reserved';
  readonly cloudProviderId?: TrainingCloudProviderId;
  readonly customWorkerUrl?: string;
  readonly steps?: number;
  readonly loraRank?: number;
  readonly learningRate?: number;
  readonly origin?: 'ui' | 'agent_tool';
}

export interface LocalDroppedImageInput {
  readonly filename: string;
  readonly dataUrl?: string;
  readonly base64?: string;
  readonly caption?: string;
}

export interface DatasetImportRequest {
  readonly sessionId?: string;
  readonly mode: TrainingDatasetSourceKind;
  readonly files?: readonly LocalDroppedImageInput[];
  readonly folderPath?: string;
  readonly query?: string;
  readonly count?: number;
}

export interface DatasetCurateRequest {
  readonly sessionId?: string;
  readonly action:
    | 'toggle_include'
    | 'update_caption'
    | 'remove_image'
    | 'include_all'
    | 'batch_sync_trigger';
  readonly imageId?: string;
  readonly included?: boolean;
  readonly caption?: string;
  readonly captionVerified?: boolean;
}

export interface ApproveTrainingRequest {
  readonly sessionId?: string;
  readonly ticketId: string;
  readonly confirmationToken: string;
  readonly userApproved: boolean;
  readonly acknowledgedLocalRisk?: boolean;
  readonly workspaceGateMode?: ExecutionGateMode;
}

export interface PrepareDraftFromToolInput {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly triggerWord: string;
  readonly approvedImageCount?: number;
  readonly targetMode?: 'cloud_ai_toolkit' | 'local_rocm_reserved';
  readonly cloudProviderId?: TrainingCloudProviderId;
  readonly steps?: number;
  readonly loraRank?: number;
  readonly datasetDir?: string;
}

interface InternalDatasetImage extends TrainingDatasetImage {
  readonly diskPath: string;
  readonly mimeType: string;
  readonly captionRevision?: number;
  readonly pendingDelete?: boolean;
}

interface InternalTrainingSession {
  readonly sessionId: string;
  title: string;
  baseArch: Exclude<ModelArch, 'universal'>;
  triggerWord: string;
  loraSlug: string;
  targetMode: 'cloud_ai_toolkit' | 'local_rocm_reserved';
  cloudProviderId: TrainingCloudProviderId;
  customWorkerUrl: string;
  steps: number;
  loraRank: number;
  learningRate: number;
  datasetDirHint?: string;
  plannedImageCountHint?: number;
  measuredGpuName?: string;
  measuredVramTotalBytes?: number;
  measuredPagefileTotalBytes?: number;
  status: TrainingJobStatus;
  images: InternalDatasetImage[];
  gridConfirmed: boolean;
  gridConfirmedAt: string | null;
  ticketId: string;
  ticketSeq: number;
  confirmationToken: string | null;
  ticketIssuedAtMs: number;
  ticketExpiresAtMs: number;
  remoteJobId: string | null;
  remoteWorkerBaseUrl: string | null;
  remoteDatasetId: string | null;
  /** R1-15: Client-allocated idempotency key for `POST /ai-toolkit/jobs` so cancellation during creation never fakes cancelled. */
  clientJobKey: string | null;
  jobSubmitEntered: boolean;
  jobCreateInFlight: boolean;
  /** R1-15 P1: True when `POST /ai-toolkit/jobs` suffered an ambiguous response drop/5xx/timeout, keeping by-key polling & cancellation active! */
  jobOutcomeUncertain: boolean;
  /** R1-12: Monotonic lock generation incremented on approval lock so pre-existing async imports cannot overwrite locked/running sessions. */
  lockGeneration: number;
  /** R1-12: Monotonic dataset mutation counter incremented before/after every dataset edit/delete/import commit to guard async `confirmDatasetGrid`. */
  datasetMutationSeq: number;
  pendingDatasetIo: number;
  cancelRequested: boolean;
  activeUploadAbort: AbortController | null;
  progressStep: number;
  totalSteps: number;
  currentLoss: number | null;
  etaSeconds: number | null;
  logTail: string[];
  artifact: TrainingArtifactRecord | null;
  errorZh: string | null;
  origin: 'ui' | 'agent_tool';
  updatedAt: string;
  collectCounter: number;
  nextImageOrdinal: number;
}

interface CloudProviderRateSpec {
  readonly providerName: string;
  readonly gpuSpec: string;
  readonly currency: 'USD' | 'CNY';
  readonly hourlyRateByArch: Readonly<Record<Exclude<ModelArch, 'universal'>, number>>;
  readonly storageFee: number;
  readonly speedMultiplier: number;
  readonly billingNoteZh: string;
}

const CLOUD_PROVIDER_CATALOG: Readonly<Record<TrainingCloudProviderId, CloudProviderRateSpec>> = {
  runpod: {
    providerName: 'RunPod · ai-toolkit Cloud GPU (RTX 4090)',
    gpuSpec: 'NVIDIA RTX 4090 24GB',
    currency: 'USD',
    hourlyRateByArch: { krea2: 0.79, flux: 0.79, illustrious: 0.49 },
    storageFee: 0.04,
    speedMultiplier: 1.0,
    billingNoteZh: '按秒计费，含容器卷临时缓存与 .safetensors 权重回传估算（实际以 RunPod 账单为准）',
  },
  autodl: {
    providerName: 'AutoDL 国内算力 · ai-toolkit (RTX 4090D)',
    gpuSpec: 'NVIDIA RTX 4090D 24GB',
    currency: 'CNY',
    hourlyRateByArch: { krea2: 2.58, flux: 2.58, illustrious: 1.98 },
    storageFee: 0.2,
    speedMultiplier: 1.05,
    billingNoteZh: '国内直连低延迟，按分钟计费，含系统盘数据挂载与模型回传预估',
  },
  modal: {
    providerName: 'Modal Serverless · ai-toolkit (A100 40GB)',
    gpuSpec: 'NVIDIA A100 40GB',
    currency: 'USD',
    hourlyRateByArch: { krea2: 1.1, flux: 1.1, illustrious: 0.78 },
    storageFee: 0.05,
    speedMultiplier: 0.76,
    billingNoteZh: '大显存免梯度检查点抖动，训练速度提升约 24%，按 GPU 实际占用秒数计费',
  },
  custom_worker: {
    providerName: '自定义远端 ai-toolkit Worker',
    gpuSpec: '自托管远端 GPU',
    currency: 'USD',
    hourlyRateByArch: { krea2: 0, flux: 0, illustrious: 0 },
    storageFee: 0,
    speedMultiplier: 1.0,
    billingNoteZh: '连接您自建的远端 ostris/ai-toolkit HTTP Worker（无第三方云端算力扣费）',
  },
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function yamlQuote(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${clean}"`;
}

export function sanitizeLoraSlug(
  raw: string,
  baseArch: Exclude<ModelArch, 'universal'>,
): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.safetensors$/i, '')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const core = cleaned || 'custom_lora';
  return core.startsWith(`${baseArch}_`) ? core : `${baseArch}_${core}`;
}

export function getCaptionStyleForArch(
  baseArch: Exclude<ModelArch, 'universal'>,
): TrainingCaptionStyle {
  return baseArch !== 'illustrious' ? 'natural_language' : 'danbooru_tags';
}

export function normalizeCaptionForArch(
  caption: string,
  baseArch: Exclude<ModelArch, 'universal'>,
  triggerWord: string,
  ensureTrigger = true,
): string {
  const cleanTrigger = triggerWord.trim();
  const normalizedRaw = caption.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();

  if (baseArch === 'illustrious') {
    const rawTags = normalizedRaw
      .split(/[,，]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const deduped: string[] = [];
    const seen = new Set<string>();
    if (ensureTrigger && cleanTrigger) {
      deduped.push(cleanTrigger);
      seen.add(cleanTrigger.toLowerCase());
    }
    for (const tag of rawTags) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(tag);
      }
    }
    return deduped.join(', ');
  }

  // Krea 2 Turbo natural language sentence style
  if (!normalizedRaw) {
    return ensureTrigger && cleanTrigger
      ? `${cleanTrigger}, crisp cinematic natural lighting, authentic fine texture`
      : 'crisp cinematic natural lighting, authentic fine texture';
  }
  // Collapse accidentally repeated leading trigger tokens (e.g. "foo, foo, ...")
  const escapedTrigger = cleanTrigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dedupedRaw = cleanTrigger
    ? normalizedRaw.replace(
        new RegExp(`^(${escapedTrigger}(?:\\s*[,，]\\s*${escapedTrigger})+)`, 'i'),
        cleanTrigger,
      )
    : normalizedRaw;
  if (!ensureTrigger || !cleanTrigger) {
    return dedupedRaw;
  }
  if (dedupedRaw.toLowerCase().includes(cleanTrigger.toLowerCase())) {
    return dedupedRaw;
  }
  return `${cleanTrigger}, ${dedupedRaw}`;
}

export function formatAspectRatioLabel(width: number, height: number): string {
  if (width <= 0 || height <= 0) return '1:1';
  const ratio = width / height;
  if (Math.abs(ratio - 1) <= 0.1) return '1:1';
  if (Math.abs(ratio - 3 / 4) <= 0.1) return '3:4';
  if (Math.abs(ratio - 4 / 3) <= 0.1) return '4:3';
  if (Math.abs(ratio - 2 / 3) <= 0.1) return '2:3';
  if (Math.abs(ratio - 3 / 2) <= 0.1) return '3:2';
  if (Math.abs(ratio - 9 / 16) <= 0.12) return '9:16';
  if (Math.abs(ratio - 16 / 9) <= 0.12) return '16:9';
  return `${width}:${height}`;
}

export function buildCropPreviewHint(
  width: number,
  height: number,
  baseArch: Exclude<ModelArch, 'universal'>,
): string {
  const ratio = height > 0 ? width / height : 1;
  if (baseArch !== 'illustrious') {
    if (ratio > 1.2) return '自动分桶 1536×1024 (横向居中裁切)';
    if (ratio < 0.82) return '自动分桶 1024×1536 (纵向居中裁切)';
    return '自动分桶 1024×1024 (等比居中裁切)';
  }
  if (ratio > 1.2) return 'SDXL 分桶 1152×896 (横向居中裁切)';
  if (ratio < 0.82) return 'SDXL 分桶 896×1152 (纵向居中裁切)';
  return 'SDXL 分桶 1024×1024 (方图居中裁切)';
}

/**
 * Extracts real pixel dimensions & MIME type from PNG / JPEG / WebP binary headers.
 */
export function parseImageDimensions(
  buffer: Buffer,
): { readonly width: number; readonly height: number; readonly mime: string; readonly ext: string } | null {
  if (buffer.length < 16) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, mime: 'image/png', ext: '.png' };
    }
  }

  // JPEG: FF D8 ... SOF0 (C0) / SOF2 (C2)
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1] ?? 0;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buffer.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) {
          return { width, height, mime: 'image/jpeg', ext: '.jpg' };
        }
      }
      offset += 2 + segLen;
    }
    return { width: 1024, height: 1024, mime: 'image/jpeg', ext: '.jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 30 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
      const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
      return { width, height, mime: 'image/webp', ext: '.webp' };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { width, height, mime: 'image/webp', ext: '.webp' };
      }
    }
    return { width: 1024, height: 1024, mime: 'image/webp', ext: '.webp' };
  }

  return null;
}

/**
 * Generates an authentic `ostris/ai-toolkit` YAML configuration tailored for
 * Krea 2 Turbo (flow-matching FP8/BF16) or Illustrious (SDXL Danbooru tags).
 */
export function buildAiToolkitYamlConfig(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly triggerWord: string;
  readonly loraSlug?: string;
  readonly datasetDir: string;
  readonly steps: number;
  readonly loraRank: number;
  readonly learningRate: number;
  readonly providerId?: TrainingCloudProviderId;
}): string {
  const usesFlow = params.baseArch !== 'illustrious';
  const slug = sanitizeLoraSlug(params.loraSlug ?? params.triggerWord, params.baseArch);
  const modelRef = params.baseArch === 'flux' ? 'flux1-dev-fp8.safetensors' : usesFlow
    ? 'krea2_turbo_fp8_scaled.safetensors'
    : 'illustrious_xl_v1.safetensors';
  const resolution = usesFlow ? '[768, 1024, 1536]' : '[1024]';
  const samplePrompt = usesFlow
    ? `${params.triggerWord}, 35mm Kodak Vision3 cinematic portrait, volumetric rim light, natural skin texture`
    : `${params.triggerWord}, masterpiece, best quality, ultra-detailed illustration, delicate painterly brushstrokes`;
  const sampleNeg = usesFlow
    ? ''
    : 'lowres, bad anatomy, bad hands, worst quality, blurry, watermark';

  const lines = [
    '# Generated by dsh-plugin-comfy-scratch (ostris/ai-toolkit v1 compatible)',
    'job: extension',
    'config:',
    `  name: ${yamlQuote(slug)}`,
    '  process:',
    '    - type: sd_trainer',
    `      training_folder: ${yamlQuote(`output/${params.baseArch}_loras`)}`,
    '      device: cuda:0',
    `      trigger_word: ${yamlQuote(params.triggerWord)}`,
    '      network:',
    '        type: lora',
    `        linear: ${params.loraRank}`,
    `        linear_alpha: ${params.loraRank}`,
    '      save:',
    '        dtype: float16',
    `        save_every: ${Math.max(200, Math.round(params.steps / 3))}`,
    '        max_step_saves_to_keep: 2',
    '        format: safetensors',
    '      datasets:',
    `        - folder_path: ${yamlQuote(params.datasetDir)}`,
    '          caption_ext: "txt"',
    '          caption_dropout_rate: 0.05',
    `          shuffle_tokens: ${usesFlow ? 'false' : 'true'}`,
    ...(usesFlow ? [] : ['          keep_tokens: 1']),
    '          cache_latents_to_disk: true',
    `          resolution: ${resolution}`,
    '      train:',
    `        batch_size: ${usesFlow ? 1 : 2}`,
    `        steps: ${params.steps}`,
    '        gradient_accumulation_steps: 1',
    '        train_unet: true',
    '        train_text_encoder: false',
    '        gradient_checkpointing: true',
    `        noise_scheduler: ${usesFlow ? 'flowmatch' : 'ddpm'}`,
    '        optimizer: adamw8bit',
    `        lr: ${params.learningRate}`,
    '        dtype: bf16',
    '      model:',
    `        name_or_path: ${yamlQuote(modelRef)}`,
    `        arch: ${yamlQuote(usesFlow ? params.baseArch : 'sdxl')}`,
    ...(usesFlow ? ['        quantize: true'] : ['        is_xl: true', '        quantize: false']),
    '      sample:',
    '        sampler: flowmatch',
    `        sample_every: ${Math.max(200, Math.round(params.steps / 3))}`,
    `        width: ${usesFlow ? 1536 : 1024}`,
    `        height: ${usesFlow ? 864 : 1024}`,
    '        prompts:',
    `          - ${yamlQuote(samplePrompt)}`,
    `        neg: ${yamlQuote(sampleNeg)}`,
    '        seed: 42',
    `        guidance_scale: ${usesFlow ? 1.0 : 5.5}`,
    `        sample_steps: ${usesFlow ? 12 : 24}`,
  ];
  return lines.join('\n');
}

/**
 * Itemized cloud GPU cost & duration estimator for `ai-toolkit` runs.
 */
export function estimateCloudTrainingCost(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly providerId: TrainingCloudProviderId;
  readonly approvedImageCount: number;
  readonly steps: number;
  readonly loraRank: number;
}): { readonly estimatedMinutes: number; readonly cloudCostEstimate: TrainingCloudCostEstimate } {
  const provider = CLOUD_PROVIDER_CATALOG[params.providerId] ?? CLOUD_PROVIDER_CATALOG.runpod;
  const baseMinutesAt1200 = params.baseArch !== 'illustrious' ? 28 : 18;
  const rankFactor = params.loraRank >= 64 ? 1.24 : params.loraRank >= 32 ? 1.12 : 1.0;
  const datasetPrepOverheadMin = Math.min(6, Math.max(1, Math.round(params.approvedImageCount / 16)));
  const estimatedMinutes = Math.max(
    12,
    Math.round(
      (params.steps / 1200) * baseMinutesAt1200 * rankFactor * provider.speedMultiplier +
        datasetPrepOverheadMin,
    ),
  );
  const unitPricePerHour = provider.hourlyRateByArch[params.baseArch];
  const computeAmount = Math.round(((estimatedMinutes / 60) * unitPricePerHour) * 100) / 100;
  const storageTransferAmount = provider.storageFee;
  const estimatedAmount = Math.round((computeAmount + storageTransferAmount) * 100) / 100;

  return {
    estimatedMinutes,
    cloudCostEstimate: {
      providerId: params.providerId,
      providerName: provider.providerName,
      gpuSpec: provider.gpuSpec,
      currency: provider.currency,
      unitPricePerHour,
      computeAmount,
      storageTransferAmount,
      estimatedAmount,
      billingNoteZh: provider.billingNoteZh,
    },
  };
}

/**
 * Evaluates local training OOM/pagefile crash risk against the verified target hardware baseline:
 * AMD Radeon RX 9070 XT (15.92GB usable VRAM) + 32GB RAM with only 8.7GB Windows pagefile.
 */
export function evaluateLocalHardwareRiskPrecheck(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly loraRank: number;
  readonly gpuName?: string;
  readonly vramTotalBytes?: number;
  readonly pagefileTotalBytes?: number;
}): TrainingLocalRiskPrecheck {
  const GB = 1024 * 1024 * 1024;
  const gpuName = params.gpuName?.trim() || 'AMD Radeon RX 9070 XT (gfx1201)';
  const vramTotalBytes = params.vramTotalBytes ?? RX9070XT_VRAM_BYTES;
  const pagefileTotalBytes = params.pagefileTotalBytes ?? WINDOWS_PAGEFILE_BYTES;
  const usesFlow = params.baseArch !== 'illustrious';
  const baseModelFootprintBytes = usesFlow
    ? KREA2_BASE_FOOTPRINT_BYTES
    : ILLUSTRIOUS_BASE_FOOTPRINT_BYTES;
  const rankOverheadBytes = params.loraRank * 24 * 1024 * 1024;
  const estimatedPeakVramBytes = usesFlow
    ? baseModelFootprintBytes + 8_200_000_000 + rankOverheadBytes
    : baseModelFootprintBytes + 7_400_000_000 + rankOverheadBytes;
  const overflowBytes = Math.max(0, estimatedPeakVramBytes - vramTotalBytes);
  const estimatedPagefilePressureBytes = usesFlow
    ? overflowBytes + 3_200_000_000
    : Math.max(2_400_000_000, overflowBytes + 1_800_000_000);

  const highOomRisk = usesFlow
    ? vramTotalBytes < 22 * GB ||
      overflowBytes >= 4 * GB ||
      estimatedPagefilePressureBytes >= pagefileTotalBytes * 0.85 ||
      params.loraRank >= 64
    : overflowBytes >= 4 * GB ||
      estimatedPagefilePressureBytes >= pagefileTotalBytes * 0.85 ||
      params.loraRank >= 64;

  const vramGb = (vramTotalBytes / GB).toFixed(2);
  const pagefileGb = (pagefileTotalBytes / GB).toFixed(1);
  const peakGb = (estimatedPeakVramBytes / GB).toFixed(1);
  const spillGb = (estimatedPagefilePressureBytes / GB).toFixed(1);

  if (usesFlow) {
    return {
      gpuName,
      vramTotalBytes,
      pagefileTotalBytes,
      baseModelFootprintBytes,
      estimatedPeakVramBytes,
      estimatedPagefilePressureBytes,
      riskLevel: highOomRisk ? 'critical' : 'elevated',
      highOomRisk,
      recommendationZh: highOomRisk
        ? '强烈建议保持「☁ 云端 ai-toolkit 训练（默认推荐）」，避免本机显存与页文件双重打爆。'
        : '当前显卡显存与页文件余量较充裕，仍优先推荐云端 ai-toolkit 以保持本机零阻塞流畅体验。',
      warningZh: highOomRisk
        ? `高危预警：${params.baseArch === 'flux' ? 'FLUX.1 按多模态档估算' : 'Krea 2 三件套基座'} 17.43GB，当前 ${gpuName} 显存 ${vramGb}GB，训练梯度峰值约 ${peakGb}GB，预计向 Windows 页文件溢出 ${spillGb}GB（当前页文件上限仅 ${pagefileGb}GB），本地训练极易触发页文件耗尽 OOM / 驱动重置，强烈建议保持云端 ai-toolkit 训练。`
        : `风险可控：当前 ${gpuName}（${vramGb}GB 显存 / ${pagefileGb}GB 页文件）运行 ${params.baseArch === 'flux' ? 'FLUX.1' : 'Krea 2'}（基座 17.43GB，训练峰值约 ${peakGb}GB）页文件压力约 ${spillGb}GB，在安全阈值内；如需解放电脑仍推荐使用云端 ai-toolkit。`,
    };
  }

  return {
    gpuName,
    vramTotalBytes,
    pagefileTotalBytes,
    baseModelFootprintBytes,
    estimatedPeakVramBytes,
    estimatedPagefilePressureBytes,
    riskLevel: highOomRisk ? 'critical' : 'elevated',
    highOomRisk,
    recommendationZh: '推荐使用云端 ai-toolkit（24GB+ 独立显存），本机保持 0 显存占用与流畅体验。',
    warningZh: highOomRisk
      ? `高危预警：Illustrious (Rank ${params.loraRank}) 训练峰值约 ${peakGb}GB，超出或逼近 ${gpuName} ${vramGb}GB 显存上限且挤压仅 ${pagefileGb}GB 的系统页文件（预计占用 ${spillGb}GB），强烈建议改用云端 ai-toolkit。`
      : vramTotalBytes >= 22 * GB
        ? `风险可控：当前 ${gpuName}（${vramGb}GB 显存 / ${pagefileGb}GB 页文件）本地训练 Illustrious (SDXL) 峰值约 ${peakGb}GB，显存与页文件余量充裕；优先推荐云端 ai-toolkit 以避免长时间占用本机。`
        : `风险提示：Illustrious (SDXL) 本地训练峰值约 ${peakGb}GB，仍会显著占用 ${gpuName} ${vramGb}GB 显存与 ${pagefileGb}GB 系统页文件并阻塞电脑，优先推荐云端 ai-toolkit 训练。`,
  };
}

/**
 * Pure helper: constructs a guardrail-safe Scratch verification canvas populated with
 * the newly trained `.safetensors` LoRA, its trigger word, and balanced hardware preset
 * (VAE Tiled 512/64 locked, single KSampler, Krea 2 cfg=1.0 locked).
 */
export function buildVerificationCanvasWorkspace(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly relativeLoraPath: string;
  readonly triggerWord: string;
  readonly gateMode: ExecutionGateMode;
  readonly strengthModel?: number;
  readonly expectedLoraSha256?: string;
  readonly sourceTrainingSessionId?: string;
}): {
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
  readonly mountedBlockId: string;
  readonly promptBlockId: string;
  readonly summaryZh: string;
} {
  const usesFlow = params.baseArch !== 'illustrious';
  const presetId = usesFlow
    ? 'break_dimension_cinema_lighting'
    : 'delicate_brush_anime_wallpaper';
  let baseWs = buildPresetWorkspaceAst(presetId, {
    gateMode: params.gateMode,
    tier: 'balanced_864p',
  });

  if (params.baseArch === 'flux') {
    const fluxBlocks: Record<string, ScratchBlockNode> = {};
    for (const block of Object.values(baseWs.blocks)) {
      fluxBlocks[block.id] = block.kind === 'model_krea2_loader'
        ? { ...block, arch: 'flux', kind: 'model_flux_loader', params: BLOCK_CATALOG.model_flux_loader.defaultParams }
        : { ...block, arch: block.arch === 'universal' ? 'universal' : 'flux' };
    }
    baseWs = { ...baseWs, blocks: fluxBlocks };
  }
  const cleanTrigger = params.triggerWord.trim() || 'custom_lora';
  const mounted = mountLoraIntoWorkspace(baseWs, {
    loraName: params.relativeLoraPath,
    arch: params.baseArch,
    triggerWords: [cleanTrigger],
    strengthModel: params.strengthModel ?? 0.8,
    strengthClip: params.strengthModel ?? 0.8,
    autoInjectTriggers: true,
    ...(params.expectedLoraSha256 ? { expectedLoraSha256: params.expectedLoraSha256 } : {}),
    ...(params.sourceTrainingSessionId
      ? { sourceTrainingSessionId: params.sourceTrainingSessionId }
      : {}),
  });

  if (!mounted.mounted) {
    throw new TrainerHubError('INVALID_INPUT', mounted.reasonZh, 422);
  }

  const blocks: Record<string, ScratchBlockNode> = { ...mounted.workspace.blocks };
  let promptBlockId = '';
  for (const node of Object.values(blocks)) {
    if (node.kind === 'prompt_positive') {
      promptBlockId = node.id;
      if (usesFlow) {
        const verificationPrompt = `${cleanTrigger}, cinematic 35mm Kodak Vision3 500T film photograph, authentic skin and material texture, dramatic volumetric rimlight, shallow depth of field, LoRA acceptance test shot`;
        blocks[node.id] = {
          ...node,
          params: {
            ...node.params,
            text: verificationPrompt,
          },
        };
      } else {
        const existingTags = Array.isArray(node.params.tags)
          ? node.params.tags.filter((t): t is string => typeof t === 'string')
          : [];
        const dedupedTags = [
          cleanTrigger,
          ...existingTags.filter((t) => t.toLowerCase() !== cleanTrigger.toLowerCase()),
        ];
        blocks[node.id] = {
          ...node,
          params: {
            ...node.params,
            tags: dedupedTags,
          },
        };
      }
      break;
    }
  }

  const workspace: ScratchWorkspaceAst = {
    ...mounted.workspace,
    title: `验收画布 · ${cleanTrigger} (${params.baseArch === 'flux' ? 'FLUX.1 中档' : usesFlow ? 'Krea 2 中档' : 'Illustrious 中档'})`,
    blocks,
    updatedAt: new Date().toISOString(),
  };

  const compiled = compileWorkspaceAst(workspace);
  if (!compiled.ok) {
    throw new TrainerHubError(
      'INVALID_INPUT',
      `验收画布未能通过 RX 9070 XT 硬件红线编译校验：${compiled.summaryZh}`,
      422,
    );
  }

  return {
    workspace,
    compiled,
    mountedBlockId: mounted.blockId,
    promptBlockId,
    summaryZh: `已一键生成「${cleanTrigger}」验收画布（${params.baseArch === 'flux' ? 'FLUX.1 中档' : usesFlow ? 'Krea 2 中档 1536×864 · cfg=1.0' : 'Illustrious 中档 1344×768 · 纯像素放大'} · ⬡ VAE 512/64 锁定），请审阅后点击「▶ 生成」验收首图。`,
  };
}

function safeTokenCompare(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Cloud-first `ai-toolkit` LoRA training hub (PROJECT_RULES.md §4.3 & ARCHITECTURE.md §7):
 * - Multi-source dataset import (local drag-drop, local folder scan, AI web ref, local multiview synth)
 * - Human curation grid with resolution/crop bucket preview & Caption proofreading
 * - Authentic `ostris/ai-toolkit` YAML generator & itemized cloud cost estimator
 * - RX 9070 XT 15.92GB VRAM + 8.7GB pagefile local OOM risk precheck
 * - Mandatory manual approval gate with cryptographic token (NEVER exempted by `auto_run`)
 * - Post-training `.safetensors` filename + binary header + SHA-256 verification & atomic `.part -> rename` into `ComfyUI-Shared`
 * - One-click verification canvas builder with trigger word & balanced safe preset
 */
function extractOriginSafe(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

export class TrainerHub {
  private readonly settings: TrainerHubSettingsView;
  private readonly resolveSharedDirFn?: () => Promise<string> | string;
  private readonly comfyClient?: ComfyClient;
  private readonly isBackendWarm?: () => boolean;
  private readonly getHardwareBaseline?: () => TrainerHardwareBaseline | null;
  private readonly cloudWorkerBaseUrl?: string;
  private readonly resolveCloudWorkerBaseUrlFn?: () => Promise<string | null> | string | null;
  private readonly fetchImpl?: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly explicitAllowedOrigins: ReadonlySet<string>;
  private readonly explicitTrustedCredentials: ReadonlySet<string> | null;
  private readonly fileOps?: AtomicReplaceFsOps;
  private readonly datasetFsOps?: DatasetFsOps;
  private readonly pollIntervalMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly maxArtifactBytes: number;
  private readonly datasetUploadChunkBytes: number;
  private readonly ticketTtlMs: number;
  private readonly now: () => number;
  private readonly onSessionUpdated?: (session: TrainingSessionSnapshot) => void;

  private readonly sessions = new Map<string, InternalTrainingSession>();
  /** R1-17: Tracks the active committed artifact owner/SHA-256 per canonical disk path. */
  private readonly installedSha256ByPath = new Map<
    string,
    { readonly sessionId: string; readonly sha256: string }
  >();
  private readonly pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly imageIoLocks = new Map<string, Promise<void>>();
  private readonly settlementWaiters = new Map<
    string,
    Array<(session: TrainingSessionSnapshot) => void>
  >();
  private readonly injectedEndpointOrigins = new Set<string>();
  private activeSessionId: string | null = null;
  private sessionSeq = 0;
  private imageSeq = 0;
  private disposed = false;
  private readonly unsubscribeWeightRegistry: () => void;

  constructor(options: TrainerHubOptions) {
    this.settings = options.settings;
    if (options.resolveSharedDir) this.resolveSharedDirFn = options.resolveSharedDir;
    if (options.comfyClient) this.comfyClient = options.comfyClient;
    if (options.isBackendWarm) this.isBackendWarm = options.isBackendWarm;
    if (options.getHardwareBaseline) this.getHardwareBaseline = options.getHardwareBaseline;
    if (options.cloudWorkerBaseUrl) {
      this.cloudWorkerBaseUrl = options.cloudWorkerBaseUrl;
      const orig = extractOriginSafe(options.cloudWorkerBaseUrl);
      if (orig) this.injectedEndpointOrigins.add(orig);
    }
    if (options.resolveCloudWorkerBaseUrl) {
      this.resolveCloudWorkerBaseUrlFn = options.resolveCloudWorkerBaseUrl;
    }
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    if (options.dnsLookup) this.dnsLookup = options.dnsLookup;
    const allowedSet = new Set<string>();
    for (const raw of options.allowedOutboundOrigins ?? []) {
      const orig = extractOriginSafe(raw);
      if (orig) allowedSet.add(orig);
    }
    this.explicitAllowedOrigins = allowedSet;
    if (options.trustedCredentialOrigins) {
      const credSet = new Set<string>();
      for (const raw of options.trustedCredentialOrigins) {
        const orig = extractOriginSafe(raw);
        if (orig) credSet.add(orig);
      }
      this.explicitTrustedCredentials = credSet;
    } else {
      this.explicitTrustedCredentials = null;
    }
    if (options.fileOps) this.fileOps = options.fileOps;
    if (options.datasetFsOps) this.datasetFsOps = options.datasetFsOps;
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_CLOUD_POLL_INTERVAL_MS);
    this.downloadTimeoutMs = Math.max(
      100,
      options.downloadTimeoutMs ?? DEFAULT_TRAINER_DOWNLOAD_TIMEOUT_MS,
    );
    this.readTimeoutMs = Math.max(
      50,
      options.readTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, this.downloadTimeoutMs),
    );
    this.cancelTimeoutMs = Math.max(
      100,
      options.cancelTimeoutMs ?? DEFAULT_TRAINER_CANCEL_TIMEOUT_MS,
    );
    this.maxArtifactBytes = Math.max(
      1,
      options.maxArtifactBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
    );
    this.datasetUploadChunkBytes = Math.max(
      1024,
      options.datasetUploadChunkBytes ?? DEFAULT_DATASET_UPLOAD_CHUNK_BYTES,
    );
    this.ticketTtlMs = Math.max(5_000, options.ticketTtlMs ?? DEFAULT_TRAINING_TICKET_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    if (options.onSessionUpdated) this.onSessionUpdated = options.onSessionUpdated;

    // R1-17 P1: Listen to ALL `.safetensors` installations across the process (including `LoraHub`)
    // so overwriting a weight path immediately invalidates any older training session claiming that path!
    this.unsubscribeWeightRegistry = subscribeCommittedWeights((record) => {
      this.installedSha256ByPath.set(record.normalizedPath, {
        sessionId: record.ownerId,
        sha256: record.sha256,
      });
      for (const sess of this.sessions.values()) {
        if (!sess.artifact) continue;
        if (this.normalizeArtifactPathKey(sess.artifact.absolutePath) !== record.normalizedPath) {
          continue;
        }
        if (sess.sessionId === record.ownerId && sess.artifact.sha256 === record.sha256) {
          continue;
        }
        if (sess.artifact.sha256 === record.sha256 && !sess.artifact.superseded) {
          continue;
        }
        sess.artifact = {
          ...sess.artifact,
          superseded: true,
          supersededBySessionId: record.ownerId,
          supersededAt: record.committedAt,
        };
        sess.logTail.push(
          `[WARN] 同名权重路径 ${sess.artifact.relativeLoraPath} 已被 ${record.ownerId}（sha256=${record.sha256.slice(0, 12)}…）替换，本会话旧摘要产物已标记为 superseded。`,
        );
        this.emitSession(sess);
      }
    });
  }

  private async resolveSharedDir(): Promise<string> {
    if (this.resolveSharedDirFn) {
      return await this.resolveSharedDirFn();
    }
    return this.settings.comfySharedDir;
  }

  private async resolveDatasetStagingDir(sessionId: string): Promise<string> {
    const sharedDir = await this.resolveSharedDir();
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(sharedDir, 'datasets', safeSession);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  private buildOutboundPolicy(): OutboundPolicy {
    const allowedOrigins = new Set<string>([
      ...this.explicitAllowedOrigins,
      ...this.injectedEndpointOrigins,
    ]);
    return {
      allowedOrigins,
      ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
    };
  }

  /**
   * R1-01: Returns the strict origin whitelist allowed to receive `cloudTrainerApiKey`:
   * - Explicit `trustedCredentialOrigins` option if provided
   * - Otherwise: admin-configured HTTPS `settings.cloudTrainerBaseUrl` + explicitly injected worker/simulator origins
   * - NEVER automatically includes session `customWorkerUrl` or third-party object storage origins!
   */
  private getTrustedCredentialOrigins(): ReadonlySet<string> {
    if (this.explicitTrustedCredentials) {
      return this.explicitTrustedCredentials;
    }
    const set = new Set<string>(this.injectedEndpointOrigins);
    const adminBase = this.settings.cloudTrainerBaseUrl?.trim();
    if (adminBase) {
      try {
        const u = new URL(adminBase);
        if (u.protocol === 'https:') {
          set.add(u.origin);
        }
      } catch {
        // ignore invalid admin URL
      }
    }
    return set;
  }

  private buildSafeHeadersForHop(
    hopUrl: URL,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...(extraHeaders ?? {}),
    };
    const key = this.settings.cloudTrainerApiKey.trim();
    if (key && this.getTrustedCredentialOrigins().has(hopUrl.origin)) {
      headers.authorization = `Bearer ${key}`;
    }
    return headers;
  }

  private async resolveCloudEndpoint(target: {
    readonly cloudProviderId: TrainingCloudProviderId;
    readonly customWorkerUrl: string;
  }): Promise<string> {
    if (target.cloudProviderId === 'custom_worker' && target.customWorkerUrl.trim()) {
      const cleaned = target.customWorkerUrl.trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(cleaned)) {
        throw new TrainerHubError(
          'INVALID_INPUT',
          '自定义 ai-toolkit Worker 地址必须以 http:// 或 https:// 开头。',
          400,
        );
      }
      // R1-03: Enforce outbound SSRF/IP policy on customWorkerUrl before any connection!
      try {
        await assertOutboundUrlAllowed(cleaned, this.buildOutboundPolicy());
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        throw err;
      }
      return cleaned;
    }
    if (this.cloudWorkerBaseUrl?.trim()) {
      return this.cloudWorkerBaseUrl.trim().replace(/\/+$/, '');
    }
    if (this.resolveCloudWorkerBaseUrlFn) {
      const resolved = await this.resolveCloudWorkerBaseUrlFn();
      if (resolved && resolved.trim()) {
        const cleaned = resolved.trim().replace(/\/+$/, '');
        const orig = extractOriginSafe(cleaned);
        if (orig) this.injectedEndpointOrigins.add(orig);
        return cleaned;
      }
    }
    if (this.settings.cloudTrainerBaseUrl?.trim()) {
      const cleaned = this.settings.cloudTrainerBaseUrl.trim().replace(/\/+$/, '');
      try {
        await assertOutboundUrlAllowed(cleaned, this.buildOutboundPolicy());
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        throw err;
      }
      return cleaned;
    }
    throw new TrainerHubError(
      'CLOUD_ENDPOINT_UNAVAILABLE',
      '尚未配置云端 ai-toolkit Worker 入口（请在仿真模式或自定义 Worker 地址中接入 RunPod / AutoDL / Modal 网关）。',
      503,
    );
  }

  private async queryHardwareTelemetry(): Promise<{
    readonly gpuName?: string;
    readonly vramTotalBytes: number;
    readonly pagefileTotalBytes: number;
  }> {
    if (this.settings.simulatorMode === 'rx9070xt_twin' && this.getHardwareBaseline) {
      const twinBaseline = this.getHardwareBaseline();
      if (twinBaseline && twinBaseline.vramTotalBytes > 0 && twinBaseline.pagefileTotalBytes > 0) {
        return twinBaseline;
      }
    }
    if (this.comfyClient && this.isBackendWarm?.()) {
      try {
        const stats = await this.comfyClient.getSystemStats(AbortSignal.timeout(1_500));
        const primaryDevice = stats.devices[0];
        return {
          ...(primaryDevice?.name ? { gpuName: primaryDevice.name } : {}),
          vramTotalBytes:
            primaryDevice && primaryDevice.vram_total > 0
              ? primaryDevice.vram_total
              : RX9070XT_VRAM_BYTES,
          pagefileTotalBytes:
            typeof stats.system.pagefile_total === 'number' && stats.system.pagefile_total > 0
              ? stats.system.pagefile_total
              : WINDOWS_PAGEFILE_BYTES,
        };
      } catch {
        // Fallback to active baseline or verified RX 9070 XT 15.92GB + 8.7GB baseline
      }
    }
    const fallbackBaseline = this.getHardwareBaseline?.();
    if (
      fallbackBaseline &&
      fallbackBaseline.vramTotalBytes > 0 &&
      fallbackBaseline.pagefileTotalBytes > 0
    ) {
      return fallbackBaseline;
    }
    return {
      gpuName: 'AMD Radeon RX 9070 XT (gfx1201)',
      vramTotalBytes: RX9070XT_VRAM_BYTES,
      pagefileTotalBytes: WINDOWS_PAGEFILE_BYTES,
    };
  }

  private invalidateGridApproval(session: InternalTrainingSession): void {
    session.gridConfirmed = false;
    session.gridConfirmedAt = null;
    session.confirmationToken = null;
    session.ticketIssuedAtMs = 0;
    session.ticketExpiresAtMs = 0;
    if (
      session.status === 'grid_confirmed' ||
      session.status === 'awaiting_manual_approval'
    ) {
      session.status = 'draft_curation';
    }
  }

  private buildSnapshot(
    session: InternalTrainingSession,
    options?: { readonly redactToken?: boolean },
  ): TrainingSessionSnapshot {
    const includedImages = session.images.filter((img) => img.included);
    const effectiveImageCount =
      includedImages.length > 0
        ? includedImages.length
        : Math.max(1, session.plannedImageCountHint ?? 24);
    const { estimatedMinutes, cloudCostEstimate } = estimateCloudTrainingCost({
      baseArch: session.baseArch,
      providerId: session.cloudProviderId,
      approvedImageCount: effectiveImageCount,
      steps: session.steps,
      loraRank: session.loraRank,
    });
    const liveTwinBaseline =
      this.settings.simulatorMode === 'rx9070xt_twin' ? this.getHardwareBaseline?.() : null;
    const fallbackBaseline = liveTwinBaseline ?? this.getHardwareBaseline?.() ?? null;
    const effectiveGpuName =
      liveTwinBaseline?.gpuName ?? session.measuredGpuName ?? fallbackBaseline?.gpuName;
    const effectiveVramTotalBytes =
      liveTwinBaseline?.vramTotalBytes ??
      session.measuredVramTotalBytes ??
      fallbackBaseline?.vramTotalBytes;
    const effectivePagefileTotalBytes =
      liveTwinBaseline?.pagefileTotalBytes ??
      session.measuredPagefileTotalBytes ??
      fallbackBaseline?.pagefileTotalBytes;
    const localRiskPrecheck = evaluateLocalHardwareRiskPrecheck({
      baseArch: session.baseArch,
      loraRank: session.loraRank,
      ...(effectiveGpuName ? { gpuName: effectiveGpuName } : {}),
      ...(effectiveVramTotalBytes !== undefined
        ? { vramTotalBytes: effectiveVramTotalBytes }
        : {}),
      ...(effectivePagefileTotalBytes !== undefined
        ? { pagefileTotalBytes: effectivePagefileTotalBytes }
        : {}),
    });
    const datasetDir =
      session.datasetDirHint ??
      `${this.settings.comfySharedDir}\\datasets\\${session.sessionId}`;
    const aiToolkitYaml = buildAiToolkitYamlConfig({
      baseArch: session.baseArch,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      datasetDir,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      providerId: session.cloudProviderId,
    });

    const includeToken =
      !options?.redactToken &&
      session.gridConfirmed &&
      typeof session.confirmationToken === 'string' &&
      session.confirmationToken.length > 0;

    const ticket: TrainingApprovalTicket = {
      ticketId: session.ticketId,
      sessionId: session.sessionId,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      ...(session.customWorkerUrl ? { customWorkerUrl: session.customWorkerUrl } : {}),
      baseArch: session.baseArch,
      approvedImageCount: includedImages.length > 0 ? includedImages.length : effectiveImageCount,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      resolutionBuckets: session.baseArch !== 'illustrious' ? [768, 1024, 1536] : [1024],
      estimatedMinutes,
      cloudCostEstimate,
      localRiskPrecheck,
      requiresManualApproval: true,
      autoRunExemptBlocked: true,
      gridConfirmed: session.gridConfirmed,
      datasetTargetRange: [RECOMMENDED_MIN_DATASET_IMAGES, RECOMMENDED_MAX_DATASET_IMAGES],
      ...(includeToken
        ? {
            confirmationToken: session.confirmationToken!,
            issuedAt: new Date(session.ticketIssuedAtMs).toISOString(),
            expiresAt: new Date(session.ticketExpiresAtMs).toISOString(),
          }
        : {}),
    };

    const publicImages: TrainingDatasetImage[] = session.images.map((img) => ({
      imageId: img.imageId,
      filename: img.filename,
      source: img.source,
      sourceLabelZh: img.sourceLabelZh,
      width: img.width,
      height: img.height,
      sizeBytes: img.sizeBytes,
      aspectLabel: img.aspectLabel,
      cropPreviewHintZh: img.cropPreviewHintZh,
      included: img.included,
      caption: img.caption,
      captionVerified: img.captionVerified,
      qualityScore: img.qualityScore,
      ...(img.qualityWarningZh ? { qualityWarningZh: img.qualityWarningZh } : {}),
      previewUrl: img.previewUrl,
    }));

    return {
      sessionId: session.sessionId,
      title: session.title,
      baseArch: session.baseArch,
      captionStyle: getCaptionStyleForArch(session.baseArch),
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      customWorkerUrl: session.customWorkerUrl,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      status: session.status,
      images: publicImages,
      includedCount: includedImages.length,
      recommendedMinImages: RECOMMENDED_MIN_DATASET_IMAGES,
      recommendedMaxImages: RECOMMENDED_MAX_DATASET_IMAGES,
      gridConfirmed: session.gridConfirmed,
      gridConfirmedAt: session.gridConfirmedAt,
      aiToolkitYaml,
      ticket,
      remoteJobId: session.remoteJobId,
      progressStep: session.progressStep,
      totalSteps: session.totalSteps,
      currentLoss: session.currentLoss,
      etaSeconds: session.etaSeconds,
      logTail: [...session.logTail],
      artifact: session.artifact ? { ...session.artifact } : null,
      errorZh: session.errorZh,
      origin: session.origin,
      updatedAt: session.updatedAt,
    };
  }

  private emitSession(session: InternalTrainingSession): TrainingSessionSnapshot {
    session.updatedAt = new Date(this.now()).toISOString();
    const snapshot = this.buildSnapshot(session);
    this.onSessionUpdated?.(snapshot);
    if (this.isDefinitivelyTerminal(session)) {
      const waiters = this.settlementWaiters.get(session.sessionId);
      if (waiters && waiters.length > 0) {
        this.settlementWaiters.delete(session.sessionId);
        for (const resolve of waiters) {
          resolve(snapshot);
        }
      }
    }
    return snapshot;
  }

  private isSessionRunning(status: TrainingJobStatus): boolean {
    return (
      status === 'uploading_dataset' ||
      status === 'training_running' ||
      status === 'cancelling' ||
      status === 'downloading_artifact' ||
      status === 'verifying_safetensors'
    );
  }

  /**
   * R1-15 P1: Blocks session mutation, ticket re-issuance, and duplicate `approveAndStartTraining`
   * whenever a remote job is running OR its creation/cancellation outcome is still unconfirmed
   * (`jobCreateInFlight`, `jobOutcomeUncertain`, or `failed` with `cancelRequested`), preventing
   * a second run on the same session from wiping `clientJobKey` / `remoteJobId` of an unsettled job!
   */
  private isSessionBusyOrUncertain(session: InternalTrainingSession): boolean {
    return (
      this.isSessionRunning(session.status) ||
      session.jobCreateInFlight ||
      session.jobOutcomeUncertain ||
      (session.status === 'failed' && session.cancelRequested)
    );
  }

  private isSessionTerminal(session: InternalTrainingSession): boolean {
    return (
      session.status === 'completed' ||
      session.status === 'failed' ||
      session.status === 'cancelled'
    );
  }

  private ensureSession(sessionId?: string): InternalTrainingSession {
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (!existing) {
        throw new TrainerHubError('SESSION_NOT_FOUND', `未找到炼丹会话：${sessionId}`, 404);
      }
      return existing;
    }
    if (this.activeSessionId) {
      const active = this.sessions.get(this.activeSessionId);
      if (active) return active;
    }
    return this.createInternalSession({});
  }

  private createInternalSession(
    input: CreateOrUpdateTrainingSessionInput,
  ): InternalTrainingSession {
    this.sessionSeq += 1;
    const baseArch: Exclude<ModelArch, 'universal'> =
      input.baseArch === 'flux' ? 'flux' : input.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
    const triggerWord =
      typeof input.triggerWord === 'string' && input.triggerWord.trim()
        ? input.triggerWord.trim()
        : baseArch !== 'illustrious'
          ? 'cinema_style_v1'
          : 'anime_brush_v1';
    const loraSlug = sanitizeLoraSlug(input.loraSlug ?? triggerWord, baseArch);
    const steps =
      typeof input.steps === 'number' && Number.isFinite(input.steps)
        ? Math.max(100, Math.min(10_000, Math.trunc(input.steps)))
        : baseArch !== 'illustrious'
          ? 1200
          : 1600;
    const loraRank =
      typeof input.loraRank === 'number' && Number.isFinite(input.loraRank)
        ? Math.max(4, Math.min(128, Math.trunc(input.loraRank)))
        : 16;
    const learningRate =
      typeof input.learningRate === 'number' &&
      Number.isFinite(input.learningRate) &&
      input.learningRate > 0
        ? Math.max(1e-6, Math.min(1e-2, input.learningRate))
        : baseArch !== 'illustrious'
          ? 0.0001
          : 0.00015;
    const sessionId = `tr_${this.now().toString(36)}_${this.sessionSeq}`;

    const session: InternalTrainingSession = {
      sessionId,
      title:
        typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : `${baseArch === 'flux' ? 'FLUX.1' : baseArch !== 'illustrious' ? 'Krea 2' : 'Illustrious'} LoRA · ${triggerWord}`,
      baseArch,
      triggerWord,
      loraSlug,
      targetMode:
        input.targetMode === 'local_rocm_reserved' ? 'local_rocm_reserved' : 'cloud_ai_toolkit',
      cloudProviderId:
        input.cloudProviderId === 'autodl' ||
        input.cloudProviderId === 'modal' ||
        input.cloudProviderId === 'custom_worker'
          ? input.cloudProviderId
          : 'runpod',
      customWorkerUrl: typeof input.customWorkerUrl === 'string' ? input.customWorkerUrl.trim() : '',
      steps,
      loraRank,
      learningRate,
      status: 'draft_curation',
      images: [],
      gridConfirmed: false,
      gridConfirmedAt: null,
      ticketId: `train-${this.now().toString(36)}-${this.sessionSeq}-1`,
      ticketSeq: 1,
      confirmationToken: null,
      ticketIssuedAtMs: 0,
      ticketExpiresAtMs: 0,
      remoteJobId: null,
      remoteWorkerBaseUrl: null,
      remoteDatasetId: null,
      clientJobKey: null,
      jobSubmitEntered: false,
      jobCreateInFlight: false,
      jobOutcomeUncertain: false,
      lockGeneration: 0,
      datasetMutationSeq: 0,
      pendingDatasetIo: 0,
      cancelRequested: false,
      activeUploadAbort: null,
      progressStep: 0,
      totalSteps: steps,
      currentLoss: null,
      etaSeconds: null,
      logTail: [],
      artifact: null,
      errorZh: null,
      origin: input.origin ?? 'ui',
      updatedAt: new Date(this.now()).toISOString(),
      collectCounter: 0,
      nextImageOrdinal: 0,
    };

    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;
    return session;
  }

  async exportColabBundle(sessionId:string,signal?:AbortSignal) {
    const s=this.sessions.get(sessionId);
    const selected=s?.images.filter(i=>i.included===true && !i.pendingDelete);
    if(s?.gridConfirmed!==true || !selected?.length)
      throw new TrainerHubError('GRID_NOT_CONFIRMED','请先人工确认训练图集',409);
    const snapshot=JSON.stringify(s.images);
    const entries=new Map<string,Buffer|string>();
    const root=await this.resolveSharedDir();
    let size=0;
    for(const [i,img] of selected.entries()){
      signal?.throwIfAborted();
      const read=await readFileWithinRealRoot(root,img.diskPath,{maxBytes:32*1024*1024});
      const type=read && sniffSafeRasterImage(read.bytes);
      if(!read||!type|| (size+=read.bytes.length)>512*1024*1024) throw Error('数据集图片无效或超限');
      const stem='dataset/'+String(i+1).padStart(3,'0')+'_'+path.parse(img.filename).name.replace(/[^\p{L}\p{N}_-]/gu,'_').slice(0,80);
      entries.set(stem+'.'+type.mime.slice(6).replace('jpeg','jpg'),read.bytes);
      entries.set(stem+'.txt',img.caption.split(',').map(t=>t.trim()).includes(s.triggerWord)?img.caption:s.triggerWord+', '+img.caption);
    }
    if(!s.gridConfirmed||snapshot!==JSON.stringify(s.images))throw new TrainerHubError('GRID_NOT_CONFIRMED','筛选已变化',409);
    if(/[\\/:]/.test(s.triggerWord)) throw Error('触发词不能包含路径');
    const yaml=buildAiToolkitYamlConfig({...s,datasetDir:'./dataset'}).replace(/training_folder: .*/,'training_folder: "./output"');
    signal?.throwIfAborted();
    return exportBundle(root,s.loraSlug+'-'+sessionId,entries,yaml);
  }

  getActiveSession(): TrainingSessionSnapshot | null {
    if (!this.activeSessionId) return null;
    const session = this.sessions.get(this.activeSessionId);
    return session ? this.buildSnapshot(session) : null;
  }

  getSession(sessionId: string): TrainingSessionSnapshot | null {
    const session = this.sessions.get(sessionId);
    return session ? this.buildSnapshot(session) : null;
  }

  createOrUpdateSession(input: CreateOrUpdateTrainingSessionInput): TrainingSessionSnapshot {
    let session: InternalTrainingSession;
    if (input.sessionId && this.sessions.has(input.sessionId)) {
      session = this.sessions.get(input.sessionId)!;
      if (this.isSessionBusyOrUncertain(session)) {
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '当前炼丹任务正在云端运行或远端终态尚待确认，请等待终态确认或完成取消后再修改参数。',
          409,
        );
      }
      let mutatedCritical = false;
      if (input.baseArch && input.baseArch !== session.baseArch) {
        session.baseArch = input.baseArch;
        session.steps = input.steps ?? (input.baseArch !== 'illustrious' ? 1200 : 1600);
        session.learningRate = input.learningRate ?? (input.baseArch !== 'illustrious' ? 0.0001 : 0.00015);
        session.loraSlug = sanitizeLoraSlug(input.loraSlug ?? session.triggerWord, session.baseArch);
        // Re-align crop hints when base architecture changes
        session.images = session.images.map((img) => ({
          ...img,
          cropPreviewHintZh: buildCropPreviewHint(img.width, img.height, session.baseArch),
        }));
        mutatedCritical = true;
      }
      if (typeof input.triggerWord === 'string' && input.triggerWord.trim()) {
        const nextTrigger = input.triggerWord.trim();
        if (nextTrigger !== session.triggerWord) {
          session.triggerWord = nextTrigger;
          if (!input.loraSlug) {
            session.loraSlug = sanitizeLoraSlug(nextTrigger, session.baseArch);
          }
          mutatedCritical = true;
        }
      }
      if (typeof input.loraSlug === 'string' && input.loraSlug.trim()) {
        session.loraSlug = sanitizeLoraSlug(input.loraSlug, session.baseArch);
        mutatedCritical = true;
      }
      if (typeof input.title === 'string' && input.title.trim()) {
        session.title = input.title.trim();
      }
      if (
        input.targetMode === 'cloud_ai_toolkit' ||
        input.targetMode === 'local_rocm_reserved'
      ) {
        if (input.targetMode !== session.targetMode) {
          session.targetMode = input.targetMode;
          mutatedCritical = true;
        }
      }
      if (
        input.cloudProviderId === 'runpod' ||
        input.cloudProviderId === 'autodl' ||
        input.cloudProviderId === 'modal' ||
        input.cloudProviderId === 'custom_worker'
      ) {
        if (input.cloudProviderId !== session.cloudProviderId) {
          session.cloudProviderId = input.cloudProviderId;
          mutatedCritical = true;
        }
      }
      if (typeof input.customWorkerUrl === 'string') {
        const nextCustomWorkerUrl = input.customWorkerUrl.trim();
        if (nextCustomWorkerUrl !== session.customWorkerUrl) {
          session.customWorkerUrl = nextCustomWorkerUrl;
          mutatedCritical = true;
        }
      }
      if (typeof input.steps === 'number' && Number.isFinite(input.steps)) {
        const nextSteps = Math.max(100, Math.min(10_000, Math.trunc(input.steps)));
        if (nextSteps !== session.steps) {
          session.steps = nextSteps;
          session.totalSteps = nextSteps;
          mutatedCritical = true;
        }
      }
      if (typeof input.loraRank === 'number' && Number.isFinite(input.loraRank)) {
        const nextRank = Math.max(4, Math.min(128, Math.trunc(input.loraRank)));
        if (nextRank !== session.loraRank) {
          session.loraRank = nextRank;
          mutatedCritical = true;
        }
      }
      if (
        typeof input.learningRate === 'number' &&
        Number.isFinite(input.learningRate) &&
        input.learningRate > 0
      ) {
        const nextLr = Math.max(1e-6, Math.min(1e-2, input.learningRate));
        if (nextLr !== session.learningRate) {
          session.learningRate = nextLr;
          mutatedCritical = true;
        }
      }
      if (input.origin) {
        session.origin = input.origin;
      }
      session.errorZh = null;
      if (mutatedCritical) {
        if (session.gridConfirmed) {
          this.issueConfirmationToken(session);
        } else {
          session.ticketSeq += 1;
          session.ticketId = `train-${this.now().toString(36)}-${this.sessionSeq}-${session.ticketSeq}`;
        }
      }
      this.activeSessionId = session.sessionId;
    } else if (!input.sessionId && this.activeSessionId && this.sessions.has(this.activeSessionId)) {
      const current = this.sessions.get(this.activeSessionId)!;
      if (this.isSessionBusyOrUncertain(current) || current.status === 'completed') {
        session = this.createInternalSession(input);
      } else {
        return this.createOrUpdateSession({ ...input, sessionId: current.sessionId });
      }
    } else {
      session = this.createInternalSession(input);
    }

    return this.emitSession(session);
  }

  /**
   * Called by `comfy_train_prepare` Agent Tool:
   * Prepares a cloud-first `ai-toolkit` draft, local RX 9070 XT risk precheck & itemized cost,
   * pushes to UI drawer via SSE, NEVER starts training, and NEVER exposes `confirmationToken` to the Agent!
   */
  prepareDraftFromTool(input: PrepareDraftFromToolInput): {
    readonly session: TrainingSessionSnapshot;
    readonly redactedTicket: TrainingApprovalTicket;
    readonly aiToolkitYaml: string;
    readonly messageZh: string;
  } {
    const session = this.createInternalSession({
      baseArch: input.baseArch,
      triggerWord: input.triggerWord,
      ...(input.targetMode ? { targetMode: input.targetMode } : {}),
      ...(input.cloudProviderId ? { cloudProviderId: input.cloudProviderId } : {}),
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
      ...(input.loraRank !== undefined ? { loraRank: input.loraRank } : {}),
      origin: 'agent_tool',
    });
    if (typeof input.approvedImageCount === 'number' && Number.isFinite(input.approvedImageCount)) {
      session.plannedImageCountHint = Math.max(1, Math.min(200, Math.trunc(input.approvedImageCount)));
    }
    if (typeof input.datasetDir === 'string' && input.datasetDir.trim()) {
      session.datasetDirHint = input.datasetDir.trim();
    }
    session.status = 'awaiting_manual_approval';
    this.emitSession(session);

    const redactedSnapshot = this.buildSnapshot(session, { redactToken: true });
    const cost = redactedSnapshot.ticket.cloudCostEstimate;
    const costDisplay =
      cost.currency === 'CNY' ? `¥${cost.estimatedAmount}` : `${cost.estimatedAmount}`;

    return {
      session: redactedSnapshot,
      redactedTicket: redactedSnapshot.ticket,
      aiToolkitYaml: redactedSnapshot.aiToolkitYaml,
      messageZh: `已生成 ${session.baseArch === 'flux' ? 'FLUX.1' : session.baseArch !== 'illustrious' ? 'Krea 2' : 'Illustrious'} 云端 ai-toolkit 训练审批单（预计 ${redactedSnapshot.ticket.estimatedMinutes} 分钟 / ${costDisplay}），未自动启动，需用户在图集网格确认并点击人工审批（不受自动直出豁免）。`,
    };
  }

  private async persistStagedImage(params: {
    readonly session: InternalTrainingSession;
    readonly buffer: Buffer;
    readonly originalFilename: string;
    readonly source: TrainingDatasetSourceKind;
    readonly sourceLabelZh: string;
    readonly caption: string;
    readonly reportedWidth?: number;
    readonly reportedHeight?: number;
    readonly qualityScore?: number;
  }): Promise<InternalDatasetImage> {
    if (params.buffer.length === 0 || params.buffer.length > MAX_LOCAL_DROP_IMAGE_BYTES) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `图片「${params.originalFilename}」体积无效或超过 16MB 限制。`,
        400,
      );
    }

    const parsed = parseImageDimensions(params.buffer);
    if (!parsed) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `文件「${params.originalFilename}」不是有效的 PNG / JPEG / WebP 图片。`,
        400,
      );
    }

    const stagingDir = await this.resolveDatasetStagingDir(params.session.sessionId);
    this.imageSeq += 1;
    const seqNum = this.imageSeq;
    params.session.nextImageOrdinal += 1;
    const imageOrdinal = params.session.nextImageOrdinal;
    const imageId = `img_${this.now().toString(36)}_${seqNum}`;
    const safeStem =
      path
        .basename(params.originalFilename, path.extname(params.originalFilename))
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 40) || imageId;
    // R1-12 P1: Use monotonic per-session `imageOrdinal` (`01_`, `02_`, ...) instead of un-updated
    // `session.images.length` so duplicate filenames within the same import batch NEVER collide on disk!
    const filename = `${String(imageOrdinal).padStart(2, '0')}_${safeStem}${parsed.ext}`;
    const diskPath = path.join(stagingDir, filename);
    const captionPath = path.join(stagingDir, `${path.basename(filename, parsed.ext)}.txt`);

    const normalizedCaption = normalizeCaptionForArch(
      params.caption,
      params.session.baseArch,
      params.session.triggerWord,
      true,
    );
    await writeFile(diskPath, params.buffer);
    await writeFile(captionPath, normalizedCaption, 'utf8');

    const width = params.reportedWidth && params.reportedWidth > 0 ? params.reportedWidth : parsed.width;
    const height =
      params.reportedHeight && params.reportedHeight > 0 ? params.reportedHeight : parsed.height;
    const minSide = Math.min(width, height);
    const qualityWarningZh =
      minSide < 512
        ? `分辨率偏低 (${width}×${height})，建议优先使用 >= 768px 清晰图或人工剔除`
        : undefined;
    const qualityScore =
      params.qualityScore ??
      (minSide >= 1024 ? 94 : minSide >= 768 ? 86 : minSide >= 512 ? 74 : 52);

    return {
      imageId,
      filename,
      source: params.source,
      sourceLabelZh: params.sourceLabelZh,
      width,
      height,
      sizeBytes: params.buffer.length,
      aspectLabel: formatAspectRatioLabel(width, height),
      cropPreviewHintZh: buildCropPreviewHint(width, height, params.session.baseArch),
      included: true,
      caption: normalizedCaption,
      captionVerified: false,
      qualityScore,
      ...(qualityWarningZh ? { qualityWarningZh } : {}),
      previewUrl: `comfy-scratch/api/training/image?sessionId=${encodeURIComponent(params.session.sessionId)}&imageId=${encodeURIComponent(imageId)}`,
      diskPath,
      mimeType: parsed.mime,
      captionRevision: 0,
    };
  }

  private async withImageIoLock<T>(
    sessionId: string,
    imageId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${sessionId}:${imageId}`;
    const prev = this.imageIoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.imageIoLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.imageIoLocks.get(key) === chained) {
        this.imageIoLocks.delete(key);
      }
    }
  }

  /**
   * Multi-source dataset ingestion:
   * - `local_drop`: dragged/selected browser image files (data URL / base64)
   * - `local_folder`: scans local directory for PNG/JPG/WebP + optional `.txt` sidecar captions
   * - `ai_web_ref`: fetches AI-assisted web reference images from configured worker/twin
   * - `local_synth_multiview`: synthesizes complementary multi-angle reference images
   */
  async importDatasetImages(request: DatasetImportRequest): Promise<{
    readonly session: TrainingSessionSnapshot;
    readonly addedCount: number;
  }> {
    const session = this.ensureSession(request.sessionId);
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '训练运行中或远端终态尚待确认，不可修改图集，请等待终态确认或取消任务。',
        409,
      );
    }

    const remainingCapacity = Math.max(0, MAX_SESSION_DATASET_IMAGES - session.images.length);
    if (remainingCapacity === 0) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `单次会话图集已达上限（${MAX_SESSION_DATASET_IMAGES} 张），请先剔除多余图片。`,
        400,
      );
    }

    // R1-12: Bind session lock generation before any await so an in-flight async import
    // can NEVER mutate `session.images` or overwrite `session.status` back to `draft_curation`
    // after `approveAndStartTraining` has synchronously locked the session!
    const entryLockGen = session.lockGeneration;
    const newlyStaged: InternalDatasetImage[] = [];

    const cleanupStagedOrThrowIfLocked = async (): Promise<void> => {
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        for (const item of newlyStaged) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的异步图集导入已自动拒绝以保护冻结图集。',
          409,
        );
      }
    };

    try {
      if (request.mode === 'local_drop') {
        const files = Array.isArray(request.files) ? request.files : [];
        if (files.length === 0) {
          throw new TrainerHubError('INVALID_INPUT', '请至少拖入或选择 1 张本地图片。', 400);
        }
        for (const file of files.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const rawB64 = file.base64
            ? file.base64
            : typeof file.dataUrl === 'string' && file.dataUrl.includes(',')
              ? file.dataUrl.slice(file.dataUrl.indexOf(',') + 1)
              : '';
          if (!rawB64) {
            throw new TrainerHubError(
              'INVALID_INPUT',
              `图片「${file.filename}」缺少有效的二进制内容。`,
              400,
            );
          }
          const buffer = Buffer.from(rawB64, 'base64');
          const starterCaption =
            typeof file.caption === 'string' && file.caption.trim()
              ? file.caption
              : session.baseArch !== 'illustrious'
                ? `${session.triggerWord}, high-detail natural reference photograph, clean lighting`
                : `${session.triggerWord}, masterpiece, best quality, detailed subject`;
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename: file.filename || 'local_drop.png',
            source: 'local_drop',
            sourceLabelZh: '本地拖入',
            caption: starterCaption,
          });
          newlyStaged.push(staged);
        }
      } else if (request.mode === 'local_folder') {
        const folderPath = typeof request.folderPath === 'string' ? request.folderPath.trim() : '';
        if (!folderPath) {
          throw new TrainerHubError('INVALID_INPUT', '请提供本地图集文件夹路径。', 400);
        }
        const resolvedFolder = path.resolve(folderPath);
        const folderStat = await stat(resolvedFolder).catch(() => null);
        if (!folderStat || !folderStat.isDirectory()) {
          throw new TrainerHubError('INVALID_INPUT', `本地图集目录不存在：${folderPath}`, 404);
        }
        const entries = (await readdir(resolvedFolder, { withFileTypes: true }))
          .filter(
            (entry) =>
              entry.isFile() &&
              ALLOWED_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
          )
          .sort((a, b) => a.name.localeCompare(b.name));

        if (entries.length === 0) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `目录「${folderPath}」内未找到 PNG / JPG / WebP 图片。`,
            422,
          );
        }

        for (const entry of entries.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const fullImagePath = path.join(resolvedFolder, entry.name);
          // R1-05: Enforce canonical realpath boundary inside the imported folder (blocks symlink/junction escape)
          let readImg;
          try {
            readImg = await readFileWithinRealRoot(resolvedFolder, fullImagePath);
          } catch (err) {
            if (err instanceof PathBoundaryViolationError) {
              throw new TrainerHubError('PATH_TRAVERSAL', err.message, 403);
            }
            throw err;
          }
          if (!readImg) continue;
          const buffer = readImg.bytes;
          const stem = path.basename(entry.name, path.extname(entry.name));
          const sidecarPath = path.join(resolvedFolder, `${stem}.txt`);
          const sidecarRead = await readFileWithinRealRoot(resolvedFolder, sidecarPath).catch(
            () => null,
          );
          const sidecarCaption = sidecarRead ? sidecarRead.bytes.toString('utf8') : '';
          const starterCaption = sidecarCaption.trim()
            ? sidecarCaption
            : session.baseArch !== 'illustrious'
              ? `${session.triggerWord}, local curated dataset frame ${stem}, crisp natural detail`
              : `${session.triggerWord}, masterpiece, best quality, ${stem.replace(/_/g, ' ')}`;
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename: entry.name,
            source: 'local_folder',
            sourceLabelZh: '本地文件夹',
            caption: starterCaption,
          });
          newlyStaged.push(staged);
        }
      } else {
        // ai_web_ref | local_synth_multiview via configured worker or isolated TrainerCloudSimulator
        const endpoint = await this.resolveCloudEndpoint(session);
        await cleanupStagedOrThrowIfLocked();
        const requestedCount =
          typeof request.count === 'number' && Number.isFinite(request.count)
            ? Math.max(1, Math.min(remainingCapacity, Math.trunc(request.count)))
            : Math.min(remainingCapacity, request.mode === 'local_synth_multiview' ? 8 : 12);

        session.collectCounter += 1;
        let resp;
        try {
          resp = await performSafeHttpRequest({
            url: `${endpoint}/ai-toolkit/datasets/collect`,
            method: 'POST',
            resolveHeaders: (hopUrl) =>
              this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              source: request.mode,
              baseArch: session.baseArch,
              triggerWord: session.triggerWord,
              query: request.query?.trim() || session.triggerWord,
              count: requestedCount,
              seedOffset: session.collectCounter,
            }),
            timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
            allowCrossOriginBodyRedirect: false,
            allowCrossOriginRedirect: false,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
        } catch (err) {
          if (err instanceof OutboundAddressBlockedError) {
            throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
          }
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            err instanceof Error ? err.message : '图集采集服务连接失败',
            502,
          );
        }
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            `图集采集服务响应异常 (HTTP ${resp.status})`,
            502,
          );
        }
        const rawBuf = await readSafeStreamToBuffer(resp, 32 * 1024 * 1024, {
          totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        });
        await cleanupStagedOrThrowIfLocked();

        const data = asRecord(JSON.parse(rawBuf.toString('utf8')) as unknown);
        const items = Array.isArray(data.items) ? data.items : [];
        const sourceLabelZh =
          request.mode === 'local_synth_multiview' ? '多角度合成' : 'AI 联网参考';

        for (const rawItem of items.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const item = asRecord(rawItem);
          const pngBase64 = typeof item.pngBase64 === 'string' ? item.pngBase64 : '';
          if (!pngBase64) continue;
          const buffer = Buffer.from(pngBase64, 'base64');
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename:
              typeof item.filename === 'string' ? item.filename : `${request.mode}.png`,
            source: request.mode,
            sourceLabelZh,
            caption: typeof item.caption === 'string' ? item.caption : session.triggerWord,
            ...(typeof item.width === 'number' ? { reportedWidth: item.width } : {}),
            ...(typeof item.height === 'number' ? { reportedHeight: item.height } : {}),
            ...(typeof item.qualityScore === 'number' ? { qualityScore: item.qualityScore } : {}),
          });
          newlyStaged.push(staged);
        }
      }

      const removeStagedFilesWithCaptions = async (items: readonly InternalDatasetImage[]) => {
        for (const item of items) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
      };

      // R1-12 P1: Execute final lockGeneration + capacity check & session mutation inside ONE
      // synchronous critical section (ZERO `await` between check and commit), cleaning up overflow AFTER!
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        await removeStagedFilesWithCaptions(newlyStaged);
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的异步图集导入已自动拒绝以保护冻结图集。',
          409,
        );
      }

      const commitCapacity = Math.max(0, MAX_SESSION_DATASET_IMAGES - session.images.length);
      const toCommit = newlyStaged.slice(0, commitCapacity);
      const overflow = newlyStaged.slice(commitCapacity);

      if (toCommit.length > 0) {
        session.images.push(...toCommit);
        session.datasetMutationSeq += 1;
        session.errorZh = null;
        this.invalidateGridApproval(session);
        session.status = 'draft_curation';
      }
      const snapshot = this.emitSession(session);

      if (overflow.length > 0) {
        await removeStagedFilesWithCaptions(overflow);
      }
      return { session: snapshot, addedCount: toCommit.length };
    } catch (err) {
      if (!(err instanceof TrainerHubError && err.code === 'TRAINING_ALREADY_RUNNING')) {
        for (const item of newlyStaged) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
      }
      throw err;
    }
  }

  async curateDataset(request: DatasetCurateRequest): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(request.sessionId);
    const writesFiles = request.action === 'update_caption' ||
      request.action === 'batch_sync_trigger' || request.action === 'remove_image';
    if (writesFiles) session.pendingDatasetIo += 1;
    try {
      return await this.applyDatasetEdit(session, request);
    } finally {
      if (writesFiles) session.pendingDatasetIo -= 1;
    }
  }

  private async applyDatasetEdit(
    session: InternalTrainingSession,
    request: DatasetCurateRequest,
  ): Promise<TrainingSessionSnapshot> {
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '训练运行中或远端终态尚待确认，不可更改筛选网格或打标内容。',
        409,
      );
    }
    const entryLockGen = session.lockGeneration;
    const assertStillEditable = () => {
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的图集编辑已自动拒绝。',
          409,
        );
      }
    };

    if (request.action === 'include_all') {
      assertStillEditable();
      const targetIncluded = request.included !== false;
      session.images = session.images.map((img) =>
        img.pendingDelete ? { ...img, included: false } : { ...img, included: targetIncluded },
      );
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
    } else if (request.action === 'batch_sync_trigger') {
      // R1-12 P1: Revoke any existing grid approval & bump `datasetMutationSeq` SYNCHRONOUSLY before first I/O await,
      // never replace `session.images` wholesale with a pre-await snapshot, and never swallow `.txt` write failures!
      assertStillEditable();
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
      const snapshotTargets = session.images
        .filter((img) => !img.pendingDelete)
        .map((img) => ({
          imageId: img.imageId,
          diskPath: img.diskPath,
          baseRevision: img.captionRevision ?? 0,
        }));
      const syncedById = new Map<
        string,
        | { readonly ok: true; readonly caption: string; readonly baseRevision: number }
        | { readonly ok: false; readonly baseRevision: number }
      >();
      const writeFailures: Array<{ readonly imageId: string; readonly message: string }> = [];

      for (const item of snapshotTargets) {
        assertStillEditable();
        await this.withImageIoLock(session.sessionId, item.imageId, async () => {
          const live = session.images.find((cur) => cur.imageId === item.imageId);
          if (!live || live.pendingDelete) {
            return;
          }
          const observedRev = live.captionRevision ?? 0;
          const nextCaption = normalizeCaptionForArch(
            live.caption,
            session.baseArch,
            session.triggerWord,
            true,
          );
          const captionPath = path.join(
            path.dirname(live.diskPath),
            `${path.basename(live.diskPath, path.extname(live.diskPath))}.txt`,
          );
          try {
            await this.writeDatasetCaptionFile(captionPath, nextCaption);
          } catch (err) {
            syncedById.set(item.imageId, { ok: false, baseRevision: observedRev });
            writeFailures.push({
              imageId: item.imageId,
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          const afterWrite = session.images.find((cur) => cur.imageId === item.imageId);
          if (!afterWrite || afterWrite.pendingDelete) {
            await this.removeDatasetFileStrict(captionPath).catch(() => {});
            return;
          }
          syncedById.set(item.imageId, {
            ok: true,
            caption: nextCaption,
            baseRevision: observedRev,
          });
        });
      }

      assertStillEditable();
      session.images = session.images.map((cur) => {
        const synced = syncedById.get(cur.imageId);
        if (!synced || cur.pendingDelete) {
          return cur;
        }
        if (!synced.ok) {
          return {
            ...cur,
            captionVerified: false,
          };
        }
        if ((cur.captionRevision ?? 0) !== synced.baseRevision) {
          return cur;
        }
        return {
          ...cur,
          caption: synced.caption,
          captionVerified: true,
          captionRevision: (cur.captionRevision ?? 0) + 1,
        };
      });
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
      if (writeFailures.length > 0) {
        this.emitSession(session);
        const detail = writeFailures
          .map((f) => `${f.imageId} (${f.message})`)
          .join('; ');
        throw new TrainerHubError(
          'DATASET_IO_FAILED',
          `批量同步触发词写入标签文件失败：${detail}`,
          500,
        );
      }
    } else {
      const imageId = typeof request.imageId === 'string' ? request.imageId.trim() : '';
      const idx = session.images.findIndex((img) => img.imageId === imageId);
      if (idx === -1) {
        throw new TrainerHubError('INVALID_INPUT', `未找到指定图集图片：${imageId}`, 404);
      }
      const target = session.images[idx]!;

      if (request.action === 'remove_image') {
        // R1-12 P1: Synchronously mark `pendingDelete = true, included = false, captionVerified = false`,
        // bump `datasetMutationSeq`, and revoke any approval ticket BEFORE the very first `await`
        // (including `withImageIoLock` queue wait and disk unlink I/O) so `approveAndStartTraining` or
        // an in-flight `confirmDatasetGrid` can NEVER approve or freeze a half-deleted image!
        assertStillEditable();
        session.images[idx] = {
          ...target,
          included: false,
          captionVerified: false,
          pendingDelete: true,
          captionRevision: (target.captionRevision ?? 0) + 1,
        };
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);

        return await this.withImageIoLock(session.sessionId, target.imageId, async () => {
          assertStillEditable();
          const curIdx = session.images.findIndex((img) => img.imageId === target.imageId);
          if (curIdx === -1) {
            return this.buildSnapshot(session);
          }
          const liveTarget = session.images[curIdx]!;
          session.images[curIdx] = {
            ...liveTarget,
            included: false,
            captionVerified: false,
            pendingDelete: true,
          };
          session.datasetMutationSeq += 1;
          this.invalidateGridApproval(session);

          const captionPath = path.join(
            path.dirname(liveTarget.diskPath),
            `${path.basename(liveTarget.diskPath, path.extname(liveTarget.diskPath))}.txt`,
          );

          const [imgDel, txtDel] = await Promise.allSettled([
            this.removeDatasetFileStrict(liveTarget.diskPath),
            this.removeDatasetFileStrict(captionPath),
          ]);

          const postIdx = session.images.findIndex((img) => img.imageId === target.imageId);
          if (imgDel.status === 'rejected' || txtDel.status === 'rejected') {
            if (postIdx >= 0) {
              const cur = session.images[postIdx]!;
              session.images[postIdx] = {
                ...cur,
                included: false,
                captionVerified: false,
                pendingDelete: true,
                captionRevision: (cur.captionRevision ?? 0) + 1,
              };
            }
            session.datasetMutationSeq += 1;
            this.invalidateGridApproval(session);
            this.emitSession(session);
            const errs = [
              imgDel.status === 'rejected'
                ? `图片删除失败(${imgDel.reason instanceof Error ? imgDel.reason.message : String(imgDel.reason)})`
                : null,
              txtDel.status === 'rejected'
                ? `标签删除失败(${txtDel.reason instanceof Error ? txtDel.reason.message : String(txtDel.reason)})`
                : null,
            ]
              .filter(Boolean)
              .join('；');
            throw new TrainerHubError(
              'DATASET_IO_FAILED',
              `移除图集项 ${target.imageId} 时磁盘清理未完成（已保留记录供重试删除）：${errs}`,
              500,
            );
          }

          assertStillEditable();
          if (postIdx >= 0) {
            session.images.splice(postIdx, 1);
          }
          session.datasetMutationSeq += 1;
          this.invalidateGridApproval(session);
          return this.emitSession(session);
        });
      } else if (request.action === 'toggle_include') {
        assertStillEditable();
        if (target.pendingDelete) {
          throw new TrainerHubError(
            'DATASET_IO_FAILED',
            `图片 ${target.imageId} 处于删除未完成待清理状态，请先重试删除。`,
            409,
          );
        }
        const nextIncluded =
          typeof request.included === 'boolean' ? request.included : !target.included;
        session.images[idx] = { ...target, included: nextIncluded };
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);
      } else if (request.action === 'update_caption') {
        assertStillEditable();
        if (target.pendingDelete) {
          throw new TrainerHubError(
            'DATASET_IO_FAILED',
            `图片 ${target.imageId} 处于删除未完成待清理状态，不可更新标签，请先重试删除。`,
            409,
          );
        }
        const nextCaption =
          typeof request.caption === 'string'
            ? request.caption.replace(/\r\n/g, '\n').trim()
            : target.caption;
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);
        await this.withImageIoLock(session.sessionId, target.imageId, async () => {
          const preLive = session.images.find((cur) => cur.imageId === imageId);
          if (!preLive || preLive.pendingDelete) {
            return;
          }
          const captionPath = path.join(
            path.dirname(preLive.diskPath),
            `${path.basename(preLive.diskPath, path.extname(preLive.diskPath))}.txt`,
          );
          try {
            await this.writeDatasetCaptionFile(captionPath, nextCaption);
          } catch (err) {
            const failIdx = session.images.findIndex((img) => img.imageId === imageId);
            if (failIdx >= 0) {
              const cur = session.images[failIdx]!;
              session.images[failIdx] = {
                ...cur,
                captionVerified: false,
              };
            }
            session.datasetMutationSeq += 1;
            this.invalidateGridApproval(session);
            this.emitSession(session);
            throw new TrainerHubError(
              'DATASET_IO_FAILED',
              `写入图片 ${imageId} 的标签文件失败：${err instanceof Error ? err.message : String(err)}`,
              500,
            );
          }
          assertStillEditable();
          const curIdx = session.images.findIndex((img) => img.imageId === imageId);
          if (curIdx >= 0 && !session.images[curIdx]!.pendingDelete) {
            const current = session.images[curIdx]!;
            session.images[curIdx] = {
              ...current,
              caption: nextCaption,
              captionVerified: request.captionVerified ?? true,
              captionRevision: (current.captionRevision ?? 0) + 1,
            };
          } else {
            await this.removeDatasetFileStrict(captionPath).catch(() => {});
          }
          session.datasetMutationSeq += 1;
        });
        this.invalidateGridApproval(session);
      }
    }

    return this.emitSession(session);
  }

  private async writeDatasetCaptionFile(captionPath: string, content: string): Promise<void> {
    if (this.datasetFsOps?.writeCaption) {
      await this.datasetFsOps.writeCaption(captionPath, content);
      return;
    }
    await writeFile(captionPath, content, 'utf8');
  }

  private async removeDatasetFileStrict(filePath: string): Promise<void> {
    if (this.datasetFsOps?.removeFile) {
      await this.datasetFsOps.removeFile(filePath);
      return;
    }
    try {
      await unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }

  private issueConfirmationToken(session: InternalTrainingSession): void {
    const nowMs = this.now();
    session.ticketSeq += 1;
    session.ticketId = `train-${nowMs.toString(36)}-${this.sessionSeq}-${session.ticketSeq}`;
    session.confirmationToken = randomBytes(24).toString('hex');
    session.ticketIssuedAtMs = nowMs;
    session.ticketExpiresAtMs = nowMs + this.ticketTtlMs;
  }

  /**
   * Explicitly marks the dataset curation grid as human-verified and mints a fresh
   * cryptographic approval ticket token required for manual training approval.
   */
  async confirmDatasetGrid(sessionId?: string): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(sessionId);
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '当前会话存在运行中或远端终态尚待确认的炼丹任务，请等待终态确认或完成取消后再确认图集。',
        409,
      );
    }

    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '图集文件操作尚未完成，请在写入或删除完成后重新确认。',
        409,
      );
    }

    const included = session.images.filter((img) => img.included && !img.pendingDelete);
    if (included.length === 0) {
      throw new TrainerHubError(
        'DATASET_EMPTY',
        '筛选网格中至少需要保留 1 张有效图片（建议 20~40 张）后才可生成炼丹审批单。',
        422,
      );
    }

    const entryLockGen = session.lockGeneration;
    const entryMutationSeq = session.datasetMutationSeq;

    // Refresh hardware baseline if backend happens to be warm (never cold-starts ComfyUI!)
    const hw = await this.queryHardwareTelemetry();

    // R1-12 & R1-15 P1: Re-verify session state, dataset version, and `pendingDelete` AFTER awaiting
    // telemetry so concurrent deletions/edits or session locks during `queryHardwareTelemetry()` can
    // NEVER be overwritten by a stale `confirmDatasetGrid` call!
    if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '确认网格期间训练会话已进入运行或终态待确认锁定状态，请勿重复签发票据。',
        409,
      );
    }
    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '确认期间图集文件操作尚未完成，请稍后重新确认。',
        409,
      );
    }
    if (session.datasetMutationSeq !== entryMutationSeq) {
      throw new TrainerHubError(
        'GRID_NOT_CONFIRMED',
        '确认网格期间图集内容发生并发变更，请重新核对最新筛选网格后再确认。',
        409,
      );
    }
    const postIncluded = session.images.filter((img) => img.included && !img.pendingDelete);
    if (postIncluded.length === 0) {
      throw new TrainerHubError(
        'DATASET_EMPTY',
        '筛选网格中至少需要保留 1 张有效图片（建议 20~40 张）后才可生成炼丹审批单。',
        422,
      );
    }

    if (hw.gpuName) {
      session.measuredGpuName = hw.gpuName;
    }
    session.measuredVramTotalBytes = hw.vramTotalBytes;
    session.measuredPagefileTotalBytes = hw.pagefileTotalBytes;

    session.gridConfirmed = true;
    session.gridConfirmedAt = new Date(this.now()).toISOString();
    session.status = 'awaiting_manual_approval';
    session.errorZh = null;
    this.issueConfirmationToken(session);

    return this.emitSession(session);
  }

  /**
   * R1-04 & R1-05: Reads a staged dataset image strictly within `realpath(datasets/<sessionId>)`
   * and verifies raster magic bytes so symlinks/junctions or active docs can never be served.
   */
  async readStagedImage(
    sessionId: string,
    imageId: string,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string } | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const item = session.images.find((img) => img.imageId === imageId);
    if (!item) return null;

    const sharedDir = await this.resolveSharedDir();
    const datasetsRoot = path.resolve(sharedDir, 'datasets');
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const stagingDir = path.resolve(datasetsRoot, safeSession);
    try {
      // Check canonical realpath against BOTH datasetsRoot (defeats replacing session dir with junction)
      // and session stagingDir (prevents cross-session access).
      await resolveRealPathWithinRoot(datasetsRoot, stagingDir, {
        requireFile: false,
        allowRootDir: false,
      });
      const read = await readFileWithinRealRoot(stagingDir, item.diskPath);
      if (!read) return null;
      const sniffed = sniffSafeRasterImage(read.bytes);
      if (!sniffed) {
        return null;
      }
      return { bytes: read.bytes, contentType: sniffed.mime };
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        throw new TrainerHubError('PATH_TRAVERSAL', err.message, 403);
      }
      return null;
    }
  }

  /**
   * Mandatory manual approval gate (PROJECT_RULES.md §4.2 & §4.3, R1-12 & R1-14):
   * NEVER exempted by `auto_run` mode! Requires:
   * 1. `userApproved === true`
   * 2. Human-confirmed dataset grid (`gridConfirmed === true`, `includedCount >= 1`)
   * 3. Valid non-expired single-use `confirmationToken` + matching `ticketId` (bound to `customWorkerUrl` & params)
   * 4. For `local_rocm_reserved`, explicit `acknowledgedLocalRisk === true`
   * 5. Synchronously locks session (`uploading_dataset`) & freezes config/images BEFORE the very first `await`!
   */
  async approveAndStartTraining(request: ApproveTrainingRequest): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(request.sessionId);

    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '当前会话存在运行中或远端终态尚待确认的炼丹任务，在远端终态确认前严禁重复提交覆盖追踪键。',
        409,
      );
    }

    if (request.userApproved !== true) {
      const autoRunSuffix =
        request.workspaceGateMode === 'auto_run'
          ? '（即使顶栏处于「自动直出」模式，启动炼丹也不受豁免）'
          : '';
      throw new TrainerHubError(
        'MANUAL_APPROVAL_REQUIRED',
        `启动炼丹必须经用户亲自审阅费用与风险审批单并点击人工确认${autoRunSuffix}。`,
        403,
      );
    }

    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '图集文件操作尚未完成，请在写入或删除完成后再启动训练。',
        409,
      );
    }

    const includedImages = session.images.filter((img) => img.included && !img.pendingDelete);
    if (!session.gridConfirmed || includedImages.length === 0) {
      throw new TrainerHubError(
        'GRID_NOT_CONFIRMED',
        '请先在「1. 图集网格筛选台」确认保留图集与 Caption 打标，未确认网格前严禁提交训练。',
        422,
      );
    }

    if (!session.confirmationToken || request.ticketId !== session.ticketId) {
      throw new TrainerHubError(
        'INVALID_CONFIRMATION_TOKEN',
        '炼丹审批票据编号不匹配或已失效（修改参数或 Worker 地址后需使用最新票据），请重新核对审批单。',
        403,
      );
    }

    if (this.now() > session.ticketExpiresAtMs) {
      session.confirmationToken = null;
      throw new TrainerHubError(
        'TICKET_EXPIRED',
        '炼丹审批票据已过期，请重新核对费用与风险后确认审批。',
        403,
      );
    }

    if (!safeTokenCompare(session.confirmationToken, request.confirmationToken ?? '')) {
      throw new TrainerHubError(
        'INVALID_CONFIRMATION_TOKEN',
        '缺少有效的人工审批确认票据（confirmationToken），已拦截未经授权的静默开练。',
        403,
      );
    }

    if (session.targetMode === 'local_rocm_reserved' && request.acknowledgedLocalRisk !== true) {
      throw new TrainerHubError(
        'LOCAL_RISK_ACK_REQUIRED',
        '选择本机 ROCm 预留模式前，必须勾选确认已知晓 RX 9070 XT 15.92GB 显存与 8.7GB 页文件高危 OOM 风险（强烈建议改用云端 ai-toolkit）。',
        422,
      );
    }

    // R1-12: Consume single-use token, bump lockGeneration, lock session as `uploading_dataset`,
    // AND freeze ALL approved config/images/workerUrl SYNCHRONOUSLY BEFORE the very first `await`!
    session.lockGeneration += 1;
    session.confirmationToken = null;
    session.errorZh = null;
    session.artifact = null;
    session.remoteJobId = null;
    session.remoteDatasetId = null;
    session.clientJobKey = null;
    session.jobSubmitEntered = false;
    session.jobCreateInFlight = false;
    session.jobOutcomeUncertain = false;
    session.cancelRequested = false;
    session.progressStep = 0;
    session.totalSteps = session.steps;
    session.currentLoss = null;
    session.etaSeconds = null;
    session.status = 'uploading_dataset';
    const uploadAbort = new AbortController();
    session.activeUploadAbort = uploadAbort;

    const frozen = {
      sessionId: session.sessionId,
      ticketId: session.ticketId,
      baseArch: session.baseArch,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      customWorkerUrl: session.customWorkerUrl,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      images: includedImages.map((img) => ({
        imageId: img.imageId,
        filename: img.filename,
        diskPath: img.diskPath,
        mimeType: img.mimeType,
        width: img.width,
        height: img.height,
        caption: img.caption,
      })),
    } as const;

    session.logTail = [
      `[trainer-hub] 已通过人工审批并锁定配置（ticket=${frozen.ticketId}，保留图集=${frozen.images.length} 张）`,
      `[trainer-hub] 正在导出仅包含入选图片的不可变图集包…`,
    ];
    this.emitSession(session);

    try {
      // R1-14: Export an IMMUTABLE curated dataset bundle containing ONLY `included === true` images
      // WITHOUT accumulating Base64 strings in memory (streams 1 file at a time for upload!).
      const stagingDir = await this.resolveDatasetStagingDir(frozen.sessionId);
      const safeBundleName = frozen.ticketId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const bundleDir = path.join(stagingDir, 'bundles', safeBundleName);
      await mkdir(bundleDir, { recursive: true });
      await resolveRealPathWithinRoot(stagingDir, bundleDir, {
        requireFile: false,
        allowRootDir: true,
      });

      const bundleHash = createHash('sha256');
      const exportedFiles: Array<{
        readonly filename: string;
        readonly bundleImgPath: string;
        readonly mimeType: string;
        readonly width: number;
        readonly height: number;
        readonly caption: string;
        readonly sha256: string;
        readonly sizeBytes: number;
      }> = [];

      const usedNames = new Set<string>();
      for (let i = 0; i < frozen.images.length; i += 1) {
        const img = frozen.images[i]!;
        const read = await readFileWithinRealRoot(stagingDir, img.diskPath);
        if (!read) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `已选图集文件缺失或无法读取：${img.filename}`,
            422,
          );
        }
        const sniffed = sniffSafeRasterImage(read.bytes);
        if (!sniffed) {
          throw new TrainerHubError(
            'INVALID_INPUT',
            `图集文件「${img.filename}」未通过栅格魔数校验，已中止导出。`,
            422,
          );
        }
        const fileSha = createHash('sha256').update(read.bytes).digest('hex');
        bundleHash.update(img.filename);
        bundleHash.update(fileSha);
        bundleHash.update(img.caption);

        const baseClean = path.basename(img.filename).replace(/[^a-zA-Z0-9._-]/g, '_') || `img_${i + 1}.png`;
        let safeFileName = baseClean;
        if (usedNames.has(safeFileName.toLowerCase())) {
          const ext = path.extname(baseClean) || '.png';
          const stem = path.basename(baseClean, ext);
          safeFileName = `${stem}_${i + 1}${ext}`;
        }
        usedNames.add(safeFileName.toLowerCase());

        const bundleImgPath = path.join(bundleDir, safeFileName);
        const bundleTxtPath = path.join(
          bundleDir,
          `${path.basename(safeFileName, path.extname(safeFileName))}.txt`,
        );
        await writeFile(bundleImgPath, read.bytes);
        await writeFile(bundleTxtPath, img.caption, 'utf8');

        exportedFiles.push({
          filename: safeFileName,
          bundleImgPath,
          mimeType: sniffed.mime,
          width: img.width,
          height: img.height,
          caption: img.caption,
          sha256: fileSha,
          sizeBytes: read.bytes.length,
        });
      }

      const bundleSha256 = bundleHash.digest('hex');
      const manifestFileEntries = exportedFiles.map((f) => ({
        filename: f.filename,
        mimeType: f.mimeType,
        width: f.width,
        height: f.height,
        caption: f.caption,
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
      }));
      await writeFile(
        path.join(bundleDir, 'manifest.json'),
        JSON.stringify(
          {
            sessionId: frozen.sessionId,
            ticketId: frozen.ticketId,
            bundleSha256,
            fileCount: manifestFileEntries.length,
            files: manifestFileEntries,
          },
          null,
          2,
        ),
        'utf8',
      );
      session.datasetDirHint = bundleDir;

      // Local ROCm reserved mode: honest hardware-safe export pointing STRICTLY to immutable bundleDir
      if (frozen.targetMode === 'local_rocm_reserved') {
        const localYaml = buildAiToolkitYamlConfig({
          baseArch: frozen.baseArch,
          triggerWord: frozen.triggerWord,
          loraSlug: frozen.loraSlug,
          datasetDir: bundleDir,
          steps: frozen.steps,
          loraRank: frozen.loraRank,
          learningRate: frozen.learningRate,
          providerId: frozen.cloudProviderId,
        });
        const yamlPath = path.join(bundleDir, 'train_config.yaml');
        await writeFile(yamlPath, localYaml, 'utf8');
        session.activeUploadAbort = null;
        session.status = 'failed';
        session.logTail = [
          `[local-precheck] RX 9070 XT 15.92GB VRAM / Windows 8.7GB pagefile risk acknowledged by user.`,
          `[local-reserved] 已将筛选后的不可变图集包 (${exportedFiles.length} 张，sha256=${bundleSha256.slice(0, 12)}…) 与 ai-toolkit 配置写入：${yamlPath}`,
          `[local-reserved] 本机未挂载独立 ROCm ai-toolkit 训练运行时；为避免 8.7GB 页文件 OOM，请切回「☁ 云端 ai-toolkit」一键启动，或使用导出配置在外部 ROCm 环境手动运行。`,
        ];
        session.errorZh = `本机 ROCm 训练为高级预留模式：已导出不可变图集与配置至 ${yamlPath}，请切回「云端 ai-toolkit」直接完成云端炼丹与自动落盘验收。`;
        return this.emitSession(session);
      }

      if (session.cancelRequested) {
        session.activeUploadAbort = null;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.logTail.push('[trainer-hub] 在上传云端前响应用户取消，未产生远端计费任务。');
        return this.emitSession(session);
      }

      // Cloud ai-toolkit priority execution
      const endpoint = await this.resolveCloudEndpoint({
        cloudProviderId: frozen.cloudProviderId,
        customWorkerUrl: frozen.customWorkerUrl,
      });
      session.remoteWorkerBaseUrl = endpoint;
      session.logTail.push(
        `[trainer-hub] 正在向 ${frozen.cloudProviderId.toUpperCase()} ai-toolkit Worker 分块流式上传 ${exportedFiles.length} 张不可变图集包（sha256=${bundleSha256.slice(0, 12)}…）…`,
      );
      this.emitSession(session);

      const uploadRequestTimeoutMs = Math.max(DEFAULT_TRAINER_REQUEST_TIMEOUT_MS, this.downloadTimeoutMs);

      // Step 1a: Initialize remote chunked dataset upload session (R1-14: strict origin lock across ALL hops!)
      const initResp = await performSafeHttpRequest({
        url: `${endpoint}/ai-toolkit/datasets/init`,
        method: 'POST',
        resolveHeaders: (hopUrl) =>
          this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          sessionId: frozen.sessionId,
          ticketId: frozen.ticketId,
          baseArch: frozen.baseArch,
          triggerWord: frozen.triggerWord,
          expectedFileCount: exportedFiles.length,
        }),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginBodyRedirect: false,
        allowCrossOriginRedirect: false,
        signal: uploadAbort.signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      if (initResp.status < 200 || initResp.status >= 300) {
        const errText = (
          await readSafeStreamToBuffer(initResp, 64 * 1024).catch(() => Buffer.alloc(0))
        ).toString('utf8');
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `初始化云端数据集上传会话失败 (HTTP ${initResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
          502,
        );
      }
      const initBuf = await readSafeStreamToBuffer(initResp, 512 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        signal: uploadAbort.signal,
      });
      const initData = asRecord(JSON.parse(initBuf.toString('utf8')) as unknown);
      const pendingDatasetId =
        typeof initData.datasetId === 'string' && initData.datasetId.trim()
          ? initData.datasetId.trim()
          : '';
      if (!pendingDatasetId) {
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          '云端 ai-toolkit Worker 未返回有效的上传会话 datasetId。',
          502,
        );
      }

      // Step 1b: R1-14 P1 — Upload each image as raw binary chunks (`<= datasetUploadChunkBytes`)
      // with ZERO caption/digest metadata in HTTP headers (all captions & SHA-256 stay strictly inside
      // the origin-locked `finalize` JSON body, eliminating both header-size overflow and redirect header leaks)!
      const chunkBytes = this.datasetUploadChunkBytes;
      for (const fileMeta of exportedFiles) {
        if (session.cancelRequested) {
          throw new Error('用户取消上传');
        }
        const fileRead = await readFileWithinRealRoot(bundleDir, fileMeta.bundleImgPath);
        if (!fileRead) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `不可变图集包文件缺失：${fileMeta.filename}`,
            422,
          );
        }
        const totalChunks = Math.max(1, Math.ceil(fileRead.bytes.length / chunkBytes));

        for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
          if (session.cancelRequested) {
            throw new Error('用户取消上传');
          }
          const start = chunkIndex * chunkBytes;
          const end = Math.min(fileRead.bytes.length, start + chunkBytes);
          const sliceBuf = fileRead.bytes.subarray(start, end);
          const putUrl = `${endpoint}/ai-toolkit/datasets/${encodeURIComponent(pendingDatasetId)}/files/${encodeURIComponent(fileMeta.filename)}?chunkIndex=${chunkIndex}&totalChunks=${totalChunks}`;

          const putResp = await performSafeHttpRequest({
            url: putUrl,
            method: 'PUT',
            resolveHeaders: (hopUrl) =>
              this.buildSafeHeadersForHop(hopUrl, {
                'content-type': 'application/octet-stream',
              }),
            body: sliceBuf,
            timeoutMs: uploadRequestTimeoutMs,
            allowCrossOriginBodyRedirect: false,
            allowCrossOriginRedirect: false,
            signal: uploadAbort.signal,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
          if (putResp.status < 200 || putResp.status >= 300) {
            const errText = (
              await readSafeStreamToBuffer(putResp, 64 * 1024).catch(() => Buffer.alloc(0))
            ).toString('utf8');
            throw new TrainerHubError(
              'CLOUD_ENDPOINT_UNAVAILABLE',
              `上传图集文件 ${fileMeta.filename} 分块 ${chunkIndex + 1}/${totalChunks} 失败 (HTTP ${putResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
              502,
            );
          }
          await readSafeStreamToBuffer(putResp, 256 * 1024, {
            totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
            signal: uploadAbort.signal,
          });
        }
      }

      // Step 1c: Finalize dataset manifest & bundle SHA-256 on worker (strict origin lock)
      const finalizeResp = await performSafeHttpRequest({
        url: `${endpoint}/ai-toolkit/datasets/${encodeURIComponent(pendingDatasetId)}/finalize`,
        method: 'POST',
        resolveHeaders: (hopUrl) =>
          this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          sessionId: frozen.sessionId,
          ticketId: frozen.ticketId,
          bundleSha256,
          files: manifestFileEntries,
        }),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginBodyRedirect: false,
        allowCrossOriginRedirect: false,
        signal: uploadAbort.signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      if (finalizeResp.status < 200 || finalizeResp.status >= 300) {
        const errText = (
          await readSafeStreamToBuffer(finalizeResp, 64 * 1024).catch(() => Buffer.alloc(0))
        ).toString('utf8');
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `校验并封存云端图集包失败 (HTTP ${finalizeResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
          502,
        );
      }
      const uploadBodyBuf = await readSafeStreamToBuffer(finalizeResp, 1024 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        signal: uploadAbort.signal,
      });
      const uploadData = asRecord(JSON.parse(uploadBodyBuf.toString('utf8')) as unknown);
      const remoteDatasetId =
        typeof uploadData.datasetId === 'string' && uploadData.datasetId.trim()
          ? uploadData.datasetId.trim()
          : pendingDatasetId;
      const remoteDatasetPath =
        typeof uploadData.datasetPath === 'string' && uploadData.datasetPath.trim()
          ? uploadData.datasetPath.trim()
          : `remote_datasets/${remoteDatasetId}`;
      session.remoteDatasetId = remoteDatasetId;

      if (session.cancelRequested) {
        session.activeUploadAbort = null;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.logTail.push('[trainer-hub] 图集上传后检测到取消请求，已中止启动远端训练任务。');
        return this.emitSession(session);
      }

      // Build remote YAML pointing strictly to remote dataset path (zero host local path!)
      const remoteYamlContent = buildAiToolkitYamlConfig({
        baseArch: frozen.baseArch,
        triggerWord: frozen.triggerWord,
        loraSlug: frozen.loraSlug,
        datasetDir: remoteDatasetPath,
        steps: frozen.steps,
        loraRank: frozen.loraRank,
        learningRate: frozen.learningRate,
        providerId: frozen.cloudProviderId,
      });
      await writeFile(path.join(bundleDir, 'train_config.yaml'), remoteYamlContent, 'utf8');

      // Step 2: R1-15 — Pre-allocate idempotent `clientJobKey` & enter job creation phase!
      const clientJobKey = `cjk_${frozen.sessionId}_${frozen.ticketId}_${randomBytes(6).toString('hex')}`;
      session.clientJobKey = clientJobKey;
      session.jobSubmitEntered = true;
      session.jobCreateInFlight = true;
      session.jobOutcomeUncertain = false;
      session.activeUploadAbort = null;

      let submitResp;
      let submitHttpStatus = 0;
      let submitted: Record<string, unknown>;
      try {
        submitResp = await performSafeHttpRequest({
          url: `${endpoint}/ai-toolkit/jobs`,
          method: 'POST',
          resolveHeaders: (hopUrl) =>
            this.buildSafeHeadersForHop(hopUrl, {
              'content-type': 'application/json',
              'x-idempotency-key': clientJobKey,
            }),
          body: JSON.stringify({
            clientJobKey,
            sessionId: frozen.sessionId,
            providerId: frozen.cloudProviderId,
            baseArch: frozen.baseArch,
            triggerWord: frozen.triggerWord,
            loraSlug: frozen.loraSlug,
            steps: frozen.steps,
            loraRank: frozen.loraRank,
            learningRate: frozen.learningRate,
            datasetId: remoteDatasetId,
            bundleSha256,
            aiToolkitYaml: remoteYamlContent,
            dataset: manifestFileEntries.map((img) => ({
              filename: img.filename,
              caption: img.caption,
              width: img.width,
              height: img.height,
              sha256: img.sha256,
            })),
          }),
          timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          allowCrossOriginBodyRedirect: false,
          allowCrossOriginRedirect: false,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
        submitHttpStatus = submitResp.status;
        if (submitResp.status < 200 || submitResp.status >= 300) {
          const errBody = (
            await readSafeStreamToBuffer(submitResp, 64 * 1024).catch(() => Buffer.alloc(0))
          ).toString('utf8');
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            `云端 ai-toolkit Worker 拒绝任务 (HTTP ${submitResp.status})${errBody ? `: ${errBody.slice(0, 140)}` : ''}`,
            502,
          );
        }
        const submitBuf = await readSafeStreamToBuffer(submitResp, 1024 * 1024, {
          totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        });
        submitted = asRecord(JSON.parse(submitBuf.toString('utf8')) as unknown);
      } catch (submitPhaseErr) {
        // Store HTTP status on error object if definitive 4xx validation rejection
        if (submitPhaseErr instanceof Error && submitHttpStatus > 0) {
          (submitPhaseErr as Error & { _submitHttpStatus?: number })._submitHttpStatus =
            submitHttpStatus;
        }
        throw submitPhaseErr;
      } finally {
        session.jobCreateInFlight = false;
      }

      const submittedStatus =
        typeof submitted.status === 'string' ? submitted.status.trim().toLowerCase() : '';
      if (submittedStatus === 'cancelled') {
        session.jobOutcomeUncertain = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push(
          `[trainer-hub] 远端已按幂等键（${clientJobKey}）确认中止该训练任务，未产生计费。`,
        );
        return this.emitSession(session);
      }

      const remoteJobId =
        typeof submitted.remoteJobId === 'string' && submitted.remoteJobId.trim()
          ? submitted.remoteJobId.trim()
          : '';
      if (!remoteJobId) {
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          '云端 ai-toolkit Worker 未返回有效的 remoteJobId。',
          502,
        );
      }

      session.remoteJobId = remoteJobId;
      session.jobOutcomeUncertain = false;
      if (session.cancelRequested) {
        session.status = 'cancelling';
        session.logTail.push(
          `[trainer-hub] 远端任务 ${remoteJobId} 创建期间收到取消指令，正在向远端发送中止确认…`,
        );
        this.emitSession(session);
        return await this.cancelTraining(session.sessionId);
      }

      session.status = 'training_running';
      session.logTail.push(
        `[trainer-hub] 云端训练任务已启动：remoteJobId=${remoteJobId}，datasetId=${remoteDatasetId}`,
      );
      const snapshot = this.emitSession(session);
      this.schedulePoll(session.sessionId);
      return snapshot;
    } catch (err) {
      session.activeUploadAbort = null;
      session.jobCreateInFlight = false;

      // R1-15: ONLY safe to report `cancelled` when cancellation happened BEFORE entering `POST /ai-toolkit/jobs`!
      if (session.cancelRequested && !session.jobSubmitEntered && !session.remoteJobId) {
        session.jobOutcomeUncertain = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 用户已取消上传，未启动远端训练任务。');
        return this.emitSession(session);
      }

      // If cancellation happened AFTER entering job creation, NEVER fake cancelled!
      if (session.cancelRequested && session.jobSubmitEntered) {
        const msg = err instanceof Error ? err.message : String(err);
        session.jobOutcomeUncertain = true;
        session.status = 'cancelling';
        session.errorZh = `任务创建阶段收到取消请求且创建响应未明确完成（${msg}），远端 GPU 可能已创建并开始计费！系统将继续按幂等键（${session.clientJobKey ?? 'unknown'}）轮询确认远端终态，请勿假定已停止计费。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      const observedSubmitHttp =
        err instanceof Error && typeof (err as Error & { _submitHttpStatus?: number })._submitHttpStatus === 'number'
          ? (err as Error & { _submitHttpStatus?: number })._submitHttpStatus!
          : 0;
      const definitiveNotCreated =
        !session.jobSubmitEntered ||
        err instanceof OutboundAddressBlockedError ||
        err instanceof PathBoundaryViolationError ||
        (observedSubmitHttp >= 400 &&
          observedSubmitHttp < 500 &&
          observedSubmitHttp !== 408 &&
          observedSubmitHttp !== 429);

      // R1-15 P1: When `POST /ai-toolkit/jobs` response was lost/timed out/5xx BEFORE user clicked cancel,
      // the remote worker MAY have already started billing! Preserve `jobOutcomeUncertain = true`, keep
      // background `by-key` polling active, AND allow subsequent `cancelTraining()` to cancel via `clientJobKey`!
      session.jobOutcomeUncertain = !definitiveNotCreated;
      session.status = 'failed';
      const mapped =
        err instanceof OutboundAddressBlockedError
          ? new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403)
          : err instanceof PathBoundaryViolationError
            ? new TrainerHubError('PATH_TRAVERSAL', err.message, 403)
            : err;
      const baseErrMsg =
        mapped instanceof Error ? mapped.message : '提交云端 ai-toolkit 训练任务失败';
      session.errorZh = session.jobOutcomeUncertain
        ? `${baseErrMsg}（创建请求响应不确定，远端作业可能已创建；后台将继续按幂等键 ${session.clientJobKey ?? 'unknown'} 追踪状态，您也可点击取消中止远端计费）`
        : baseErrMsg;
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
      if (session.jobOutcomeUncertain) {
        this.schedulePoll(session.sessionId);
      }
      throw mapped;
    }
  }

  private schedulePoll(sessionId: string): void {
    if (this.disposed) return;
    const existing = this.pollTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pollTimers.delete(sessionId);
      void this.pollCloudJobOnce(sessionId);
    }, this.pollIntervalMs);
    this.pollTimers.set(sessionId, timer);
  }

  private async pollCloudJobOnce(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const session = this.sessions.get(sessionId);
    if (
      !session ||
      (session.status !== 'training_running' &&
        session.status !== 'cancelling' &&
        !session.jobOutcomeUncertain) ||
      !session.remoteWorkerBaseUrl ||
      (!session.remoteJobId && !session.clientJobKey)
    ) {
      return;
    }

    const pollGeneration = session.lockGeneration;
    let remoteCompleted = false;
    const wasCancelling = session.status === 'cancelling' || session.cancelRequested;

    try {
      const pollUrl = session.remoteJobId
        ? `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/${encodeURIComponent(session.remoteJobId)}`
        : `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey!)}`;

      const resp = await performSafeHttpRequest({
        url: pollUrl,
        method: 'GET',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });

      // R1-15: If polling by `clientJobKey` returned 404 and the create request already finished,
      // send a by-key cancel tombstone to guarantee late creation cannot start billing!
      if (!session.remoteJobId && session.clientJobKey && resp.status === 404) {
        resp.bodyStream.destroy();
        resp.dispose();
        if (session.jobCreateInFlight) {
          this.schedulePoll(sessionId);
          return;
        }
        if (wasCancelling) {
          await this.cancelByClientJobKey(session);
          return;
        }
        // R1-15 P1: Uncertain failed submit returned 404 on `GET /by-key/:key` -> plant tombstone via
        // `POST /by-key/:key/cancel`, and ONLY clear `jobOutcomeUncertain` / stop polling AFTER Worker
        // affirmatively confirms tombstone/cancellation registration (`status === 'cancelled'`) or terminal state!
        try {
          const cancelResp = await performSafeHttpRequest({
            url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}/cancel`,
            method: 'POST',
            resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
            timeoutMs: this.cancelTimeoutMs,
            allowCrossOriginRedirect: false,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
          const cancelBuf = await readSafeStreamToBuffer(cancelResp, 512 * 1024, {
            totalTimeoutMs: this.cancelTimeoutMs,
          }).catch(() => Buffer.alloc(0));

          if (this.isDefinitivelyTerminal(session)) {
            return;
          }

          if (cancelResp.status < 200 || cancelResp.status >= 300 || cancelBuf.length === 0) {
            this.schedulePoll(sessionId);
            return;
          }

          const parsedCancel = asRecord(JSON.parse(cancelBuf.toString('utf8')) as unknown);
          if (typeof parsedCancel.remoteJobId === 'string' && parsedCancel.remoteJobId.trim()) {
            session.remoteJobId = parsedCancel.remoteJobId.trim();
          }
          const confirmedStatus =
            typeof parsedCancel.status === 'string' ? parsedCancel.status.trim().toLowerCase() : '';

          if (confirmedStatus === 'cancelled') {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            if ((session.status as string) === 'cancelling' || wasCancelling) {
              session.status = 'cancelled';
              session.etaSeconds = 0;
              session.errorZh = null;
            }
            this.emitSession(session);
            return;
          }

          if (confirmedStatus === 'failed') {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            session.status = 'failed';
            this.emitSession(session);
            return;
          }

          if (confirmedStatus === 'completed') {
            await this.recoverCompletedJobFromCancelReceipt(session, parsedCancel);
            return;
          }

          // R1-15 P1: Worker created the job right before `/cancel` arrived and returned `cancelling` / `running`:
          // transition session into `cancelling` (NEVER leave `status === 'failed'`) and keep `jobOutcomeUncertain = true` + polling!
          session.cancelRequested = true;
          session.status = 'cancelling';
          session.jobOutcomeUncertain = true;
          this.emitSession(session);
          this.schedulePoll(sessionId);
          return;
        } catch {
          // Transport/timeout/parse failure on `/by-key/:key/cancel` -> NEVER clear `jobOutcomeUncertain`!
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
      }

      if (resp.status < 200 || resp.status >= 300) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new Error(`轮询云端训练状态失败 (HTTP ${resp.status})`);
      }
      const rawBuf = await readSafeStreamToBuffer(resp, 2 * 1024 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
      });
      if (session.lockGeneration !== pollGeneration || this.isDefinitivelyTerminal(session)) return;
      const data = asRecord(JSON.parse(rawBuf.toString('utf8')) as unknown);
      if (
        !session.remoteJobId &&
        typeof data.remoteJobId === 'string' &&
        data.remoteJobId.trim()
      ) {
        session.remoteJobId = data.remoteJobId.trim();
      }
      const remoteStatus = data.status;
      if (typeof remoteStatus !== 'string' ||
          !['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled'].includes(remoteStatus)) {
        throw new Error('云端训练状态响应缺少有效的作业状态');
      }
      if (typeof data.progressStep === 'number' && Number.isFinite(data.progressStep)) {
        session.progressStep = data.progressStep;
      }
      if (typeof data.totalSteps === 'number' && Number.isFinite(data.totalSteps)) {
        session.totalSteps = data.totalSteps;
      }
      if (typeof data.currentLoss === 'number' && Number.isFinite(data.currentLoss)) {
        session.currentLoss = data.currentLoss;
      }
      if (typeof data.etaSeconds === 'number' && Number.isFinite(data.etaSeconds)) {
        session.etaSeconds = data.etaSeconds;
      }
      if (Array.isArray(data.logTail)) {
        session.logTail = data.logTail
          .filter((line): line is string => typeof line === 'string')
          .slice(-24);
      }

      if (remoteStatus === 'cancelled') {
        if (session.jobCreateInFlight) {
          this.schedulePoll(sessionId);
          return;
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已确认训练任务中止，停止计费。');
        this.emitSession(session);
        return;
      }

      if (remoteStatus === 'failed') {
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh =
          typeof data.error === 'string' && data.error.trim()
            ? `云端训练失败：${data.error}`
            : '云端 ai-toolkit 训练任务执行失败。';
        this.emitSession(session);
        return;
      }

      const nowCancelling =
        wasCancelling || session.cancelRequested || session.status === 'cancelling';

      if (remoteStatus === 'completed') {
        remoteCompleted = true;
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        if (nowCancelling) {
          session.errorZh = null;
          session.logTail.push(
            '[trainer-hub] 注意：取消请求与远端完成并发，远端在中止生效前已完成训练，正在校验并回收产物权重。',
          );
        }
        const artifactObj = asRecord(data.artifact);
        await this.downloadVerifyAndInstallArtifact(session, {
          filename: typeof artifactObj.filename === 'string' ? artifactObj.filename : '',
          downloadUrl: typeof artifactObj.downloadUrl === 'string' ? artifactObj.downloadUrl : '',
          expectedSha256:
            typeof artifactObj.sha256 === 'string' ? artifactObj.sha256.trim().toLowerCase() : undefined,
        });
        return;
      }

      // Recovered a live remote job after uncertain create response:
      // transition `failed -> cancelling` when cancelling, or `failed -> training_running` otherwise,
      // BEFORE clearing `jobOutcomeUncertain` so `cancelTraining` can NEVER hit an early `failed` guard!
      if (session.status === 'failed') {
        if (nowCancelling) {
          session.status = 'cancelling';
        } else {
          session.status = 'training_running';
          session.errorZh = null;
          session.logTail.push(
            `[trainer-hub] 已按幂等键（${session.clientJobKey ?? ''}）恢复远端运行态作业跟踪（remoteJobId=${session.remoteJobId ?? 'pending'}）。`,
          );
        }
      }
      session.jobOutcomeUncertain = false;
      session.errorZh = null;

      if (
        nowCancelling &&
        (remoteStatus === 'running' || remoteStatus === 'queued' || remoteStatus === 'cancelling')
      ) {
        session.status = 'cancelling';
        if (remoteStatus === 'cancelling') {
          this.emitSession(session);
          this.schedulePoll(sessionId);
          return;
        }
        if (session.remoteJobId) {
          await this.cancelTraining(session.sessionId).catch(() => {});
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
        if (session.clientJobKey) {
          session.jobOutcomeUncertain = true;
          await this.cancelByClientJobKey(session).catch(() => {});
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
      }

      this.emitSession(session);
      this.schedulePoll(sessionId);
    } catch (err) {
      if (session.lockGeneration !== pollGeneration || this.isDefinitivelyTerminal(session)) return;
      if (!remoteCompleted && (session.remoteJobId !== null || session.clientJobKey !== null || session.jobSubmitEntered)) {
        session.jobOutcomeUncertain = true;
        const msg = err instanceof Error ? err.message : '远端状态轮询异常';
        session.errorZh = `轮询异常（${msg}），正在按原作业身份重试。`;
        session.logTail = [...session.logTail, `[WARN] ${session.errorZh}`].slice(-24);
        this.emitSession(session);
        this.schedulePoll(sessionId);
        return;
      }
      session.status = 'failed';
      session.errorZh =
        err instanceof Error ? err.message : '云端训练进度轮询中断';
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
    }
  }

  /**
   * Downloads trained artifact from cloud worker or third-party object storage with:
   * - Per-hop origin-scoped credential isolation (R1-01: third-party storage NEVER receives cloudTrainerApiKey!)
   * - Outbound SSRF/IP isolation across direct & redirects (R1-03)
   * - Streaming write to exclusive per-session random `.part` with byte cap & total/idle timeouts (R1-16, R1-17)
   * - Same-stream SHA-256 + strict shared `verifySafetensorsFile` (R1-17, R1-20)
   * - Serialized `.bak` transactional commit with rollback on failure (R1-17, R1-18)
   */
  private async downloadVerifyAndInstallArtifact(
    session: InternalTrainingSession,
    remoteArtifact: {
      readonly filename: string;
      readonly downloadUrl: string;
      readonly expectedSha256?: string;
    },
  ): Promise<void> {
    let partPath: string | null = null;
    try {
      session.status = 'downloading_artifact';
      session.logTail.push(`[trainer-hub] 云端训练完成，开始流式拉取产物并执行 .safetensors 安全校验…`);
      this.emitSession(session);

      // 1. Strict `.safetensors` extension & filename whitelist (rejects .ckpt/.pt/.pickle/traversal)
      let safeFilename: string;
      try {
        safeFilename = assertSafetensorsFilename(
          remoteArtifact.filename || `${session.loraSlug}.safetensors`,
          '云端训练产物文件名',
        );
      } catch (err) {
        throw new TrainerHubError(
          'UNSUPPORTED_ARTIFACT_FORMAT',
          err instanceof Error ? err.message : '仅允许落盘 .safetensors 格式训练产物',
          422,
        );
      }

      if (!remoteArtifact.downloadUrl) {
        throw new TrainerHubError('ARTIFACT_NOT_READY', '云端未提供训练产物下载链接。', 502);
      }

      const sharedDir = await this.resolveSharedDir();
      const lorasBaseDir = path.resolve(sharedDir, 'models', 'loras');
      const targetArchDir = path.resolve(lorasBaseDir, session.baseArch);
      const safeFinalPath = path.resolve(targetArchDir, safeFilename);
      const relCheck = path.relative(targetArchDir, safeFinalPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new TrainerHubError('PATH_TRAVERSAL', '检测到非法产物落盘路径，已拒绝写入。', 403);
      }

      await mkdir(targetArchDir, { recursive: true });
      await resolveRealPathWithinRoot(lorasBaseDir, targetArchDir, {
        requireFile: false,
        allowRootDir: true,
      });

      // R1-01, R1-03 & R1-16: Single shared absolute deadline spanning DNS, connect, redirects & streaming!
      const downloadDeadlineMs = Date.now() + this.downloadTimeoutMs;
      let resp;
      try {
        resp = await performSafeHttpRequest({
          url: remoteArtifact.downloadUrl,
          method: 'GET',
          resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
          timeoutMs: this.downloadTimeoutMs,
          deadlineMs: downloadDeadlineMs,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        if (err instanceof DownloadTimeoutError) {
          throw new TrainerHubError('CLOUD_ENDPOINT_UNAVAILABLE', err.message, 504);
        }
        throw err;
      }

      if (resp.status < 200 || resp.status >= 300) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `下载训练产物失败 (HTTP ${resp.status})`,
          502,
        );
      }

      // R1-16 & R1-17: Exclusive per-session random `.part` file + streaming byte limit + same-stream SHA-256!
      const safeSessionTag = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      partPath = `${safeFinalPath}.part.${safeSessionTag}.${randomBytes(8).toString('hex')}`;

      let streamed: { readonly receivedBytes: number; readonly sha256: string };
      try {
        streamed = await streamDownloadToPartFile({
          response: resp,
          partPath,
          maxBytes: this.maxArtifactBytes,
          totalTimeoutMs: this.downloadTimeoutMs,
          deadlineMs: downloadDeadlineMs,
          idleReadTimeoutMs: this.readTimeoutMs,
        });
      } catch (err) {
        if (err instanceof DownloadSizeLimitError) {
          throw new TrainerHubError('ARTIFACT_SIZE_LIMIT', err.message, 413);
        }
        if (err instanceof DownloadTimeoutError) {
          throw new TrainerHubError('CLOUD_ENDPOINT_UNAVAILABLE', err.message, 504);
        }
        throw err;
      }

      // 2. Binary `.safetensors` header structure & same-stream SHA-256 verification (R1-17, R1-20)
      session.status = 'verifying_safetensors';
      session.logTail.push(`[trainer-hub] 正在校验 .safetensors 二进制张量头与同流 SHA-256 完整性…`);
      this.emitSession(session);

      let verified: { readonly headerBytes: number; readonly tensorCount: number; readonly sizeBytes: number };
      try {
        verified = await verifySafetensorsFile(partPath);
      } catch (err) {
        throw new TrainerHubError(
          'INVALID_SAFETENSORS_BINARY',
          err instanceof Error ? err.message : '训练产物不是合法的 .safetensors 二进制文件',
          422,
        );
      }

      const actualSha256 = streamed.sha256;
      if (remoteArtifact.expectedSha256 && remoteArtifact.expectedSha256 !== actualSha256) {
        throw new TrainerHubError(
          'CHECKSUM_MISMATCH',
          `训练产物 SHA-256 校验失败（期望 ${remoteArtifact.expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已清理临时文件。`,
          422,
        );
      }

      // 3. R1-17 & R1-18: Per-path serialized transactional `.bak` replace + atomic superseded marking
      // inside the SAME commit critical section so an overwritten older session can NEVER mount wrong weights!
      const relativeLoraPath = `${session.baseArch}/${safeFilename}`;
      const installedAt = new Date(this.now()).toISOString();
      const normPathKey = this.normalizeArtifactPathKey(safeFinalPath);

      await atomicReplaceFileWithBackup(partPath, safeFinalPath, {
        ...(this.fileOps ?? {}),
        onCommitted: async () => {
          if (this.fileOps?.onCommitted) {
            await this.fileOps.onCommitted();
          }
          this.installedSha256ByPath.set(normPathKey, {
            sessionId: session.sessionId,
            sha256: actualSha256,
          });
          session.artifact = {
            filename: safeFilename,
            relativeLoraPath,
            absolutePath: safeFinalPath,
            sizeBytes: verified.sizeBytes,
            sha256: actualSha256,
            verifiedHeader: true,
            installedAt,
            triggerWord: session.triggerWord,
            baseArch: session.baseArch,
            verificationCanvasBuilt: false,
            superseded: false,
          };
          // R1-17 P1: Broadcast to the process-wide shared weight registry (informing all TrainerHub/QueueScheduler instances!)
          recordCommittedWeightFile({
            absolutePath: safeFinalPath,
            sha256: actualSha256,
            ownerId: session.sessionId,
            source: 'trainer_hub',
            committedAt: installedAt,
          });

          // Mark every other session that previously claimed this exact disk path as `superseded`!
          for (const other of this.sessions.values()) {
            if (other.sessionId === session.sessionId || !other.artifact) continue;
            if (this.normalizeArtifactPathKey(other.artifact.absolutePath) !== normPathKey) continue;
            if (other.artifact.sha256 === actualSha256 && !other.artifact.superseded) continue;
            other.artifact = {
              ...other.artifact,
              superseded: true,
              supersededBySessionId: session.sessionId,
              supersededAt: installedAt,
            };
            other.logTail.push(
              `[WARN] 同名权重路径 ${relativeLoraPath} 已被新会话（${session.sessionId}，sha256=${actualSha256.slice(0, 12)}…）替换，本会话旧摘要产物已标记为 superseded，禁止错挂验收画布。`,
            );
            this.emitSession(other);
          }
        },
      });
      partPath = null;

      // Refresh local ComfyUI-Shared model index if client available
      if (this.comfyClient) {
        await this.comfyClient
          .discoverModels(sharedDir, { queryObjectInfo: this.isBackendWarm?.() === true })
          .catch(() => {});
      }

      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'completed';
      session.etaSeconds = 0;
      session.errorZh = null;
      session.progressStep = session.totalSteps;
      session.logTail.push(
        `[trainer-hub] ✓ .safetensors 校验通过（${verified.tensorCount} 个张量，sha256=${actualSha256.slice(0, 12)}…），已原子落盘 ComfyUI-Shared/models/loras/${relativeLoraPath}`,
      );
      this.emitSession(session);
    } catch (err) {
      if (partPath) {
        await rm(partPath, { force: true }).catch(() => {});
      }
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'failed';
      session.errorZh =
        err instanceof Error ? err.message : '训练产物校验与落盘失败';
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
    }
  }

  private normalizeArtifactPathKey(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  /**
   * R1-15 helper: Cancels or plants a cancellation tombstone via idempotent `clientJobKey`
   * when cancellation occurs during or after `POST /ai-toolkit/jobs` before `remoteJobId` is known.
   */
  private async cancelByClientJobKey(
    session: InternalTrainingSession,
  ): Promise<TrainingSessionSnapshot> {
    if (!session.clientJobKey || !session.remoteWorkerBaseUrl) {
      return this.buildSnapshot(session);
    }
    session.status = 'cancelling';
    session.logTail.push(
      `[trainer-hub] 正在按幂等键（${session.clientJobKey}）向远端确认中止状态…`,
    );
    this.emitSession(session);

    try {
      const resp = await performSafeHttpRequest({
        url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}/cancel`,
        method: 'POST',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: this.cancelTimeoutMs,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      const bodyBuf = await readSafeStreamToBuffer(resp, 512 * 1024, {
        totalTimeoutMs: this.cancelTimeoutMs,
      }).catch(() => Buffer.alloc(0));

      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }

      if (resp.status < 200 || resp.status >= 300) {
        const detail = bodyBuf.toString('utf8').slice(0, 140);
        session.status = 'cancelling';
        session.errorZh = `按幂等键取消远端任务失败（HTTP ${resp.status}${detail ? `: ${detail}` : ''}），远端 GPU 可能仍在运行计费！系统将继续轮询确认远端终态。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      let remoteStatus = 'cancelling';
      let parsedByKeyCancel: Record<string, unknown> = {};
      if (bodyBuf.length > 0) {
        try {
          parsedByKeyCancel = asRecord(JSON.parse(bodyBuf.toString('utf8')) as unknown);
          if (
            typeof parsedByKeyCancel.remoteJobId === 'string' &&
            parsedByKeyCancel.remoteJobId.trim()
          ) {
            session.remoteJobId = parsedByKeyCancel.remoteJobId.trim();
          }
          if (typeof parsedByKeyCancel.status === 'string' && parsedByKeyCancel.status.trim()) {
            remoteStatus = parsedByKeyCancel.status.trim().toLowerCase();
          }
        } catch {
          // treat non-JSON as pending confirmation
        }
      }

      if (remoteStatus === 'cancelled' && !session.jobCreateInFlight) {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已按幂等键确认中止训练任务。');
        return this.emitSession(session);
      }

      if (remoteStatus === 'completed') {
        await this.recoverCompletedJobFromCancelReceipt(session, parsedByKeyCancel);
        return this.buildSnapshot(session);
      }

      if (remoteStatus === 'failed') {
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh = '远端任务已处于失败终态。';
        return this.emitSession(session);
      }

      session.status = 'cancelling';
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    } catch (err) {
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      session.status = 'cancelling';
      session.errorZh = `按幂等键查询/取消远端任务超时或失败（${errMsg}），远端 GPU 可能仍在计费！系统将继续轮询直至远端确认终态。`;
      session.logTail.push(`[WARN] ${session.errorZh}`);
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    }
  }

  /**
   * R1-15 P1: Recovers & installs the trained `.safetensors` artifact when `POST .../cancel` reports
   * `status === 'completed'` (cancel raced with remote completion), NEVER clearing `jobOutcomeUncertain`
   * while `session.status === 'failed'` before the completed record & artifact are actually retrieved!
   */
  private async recoverCompletedJobFromCancelReceipt(
    session: InternalTrainingSession,
    parsedCancel: Record<string, unknown>,
  ): Promise<void> {
    session.errorZh = null;
    session.logTail.push(
      '[trainer-hub] 远端报告任务已在取消到达前完成，正在拉取并校验最终训练产物…',
    );
    const inlineArtifact = asRecord(parsedCancel.artifact);
    const inlineDownloadUrl =
      typeof inlineArtifact.downloadUrl === 'string' ? inlineArtifact.downloadUrl.trim() : '';
    if (inlineDownloadUrl) {
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      await this.downloadVerifyAndInstallArtifact(session, {
        filename: typeof inlineArtifact.filename === 'string' ? inlineArtifact.filename : '',
        downloadUrl: inlineDownloadUrl,
        expectedSha256:
          typeof inlineArtifact.sha256 === 'string'
            ? inlineArtifact.sha256.trim().toLowerCase()
            : undefined,
      });
      return;
    }

    // Keep session in a pollable state (`training_running` / `cancelling` + `jobOutcomeUncertain = true`)
    // until `GET /jobs/:id` or `GET /by-key/:key` fetches the completed record and installs the artifact!
    session.jobOutcomeUncertain = true;
    session.status = session.cancelRequested ? 'cancelling' : 'training_running';
    this.emitSession(session);

    if (session.remoteJobId) {
      await this.pollCloudJobOnce(session.sessionId);
      return;
    }

    if (session.clientJobKey && session.remoteWorkerBaseUrl) {
      try {
        const getResp = await performSafeHttpRequest({
          url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}`,
          method: 'GET',
          resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
          timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          allowCrossOriginRedirect: false,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
        if (getResp.status >= 200 && getResp.status < 300) {
          const buf = await readSafeStreamToBuffer(getResp, 2 * 1024 * 1024, {
            totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          });
          const rec = asRecord(JSON.parse(buf.toString('utf8')) as unknown);
          if (typeof rec.remoteJobId === 'string' && rec.remoteJobId.trim()) {
            session.remoteJobId = rec.remoteJobId.trim();
          }
          const recArtifact = asRecord(rec.artifact);
          const recDownloadUrl =
            typeof recArtifact.downloadUrl === 'string' ? recArtifact.downloadUrl.trim() : '';
          if (recDownloadUrl) {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            await this.downloadVerifyAndInstallArtifact(session, {
              filename: typeof recArtifact.filename === 'string' ? recArtifact.filename : '',
              downloadUrl: recDownloadUrl,
              expectedSha256:
                typeof recArtifact.sha256 === 'string'
                  ? recArtifact.sha256.trim().toLowerCase()
                  : undefined,
            });
            return;
          }
        } else {
          getResp.bodyStream.destroy();
          getResp.dispose();
        }
      } catch {
        // Fall through to scheduled poll while preserving `jobOutcomeUncertain = true`
      }
    }

    if (!this.isDefinitivelyTerminal(session)) {
      this.schedulePoll(session.sessionId);
    }
  }

  private isDefinitivelyTerminal(session: InternalTrainingSession): boolean {
    return (
      session.status === 'completed' ||
      session.status === 'cancelled' ||
      (session.status === 'failed' && !session.jobOutcomeUncertain && !session.cancelRequested)
    );
  }

  /**
   * R1-15: Honest remote cancellation — NEVER fakes `cancelled` on HTTP 500/timeout/network failure
   * OR while `POST /ai-toolkit/jobs` creation is in flight/ambiguous (`jobOutcomeUncertain`).
   */
  async cancelTraining(sessionId?: string): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(sessionId);

    // R1-15 P1: ONLY treat `failed` as terminal when BOTH `jobOutcomeUncertain === false` AND `!session.cancelRequested`!
    if (this.isDefinitivelyTerminal(session)) {
      return this.buildSnapshot(session);
    }

    session.cancelRequested = true;

    // Uploading dataset BEFORE entering job creation -> safe to abort upload locally
    if (session.status === 'uploading_dataset' && !session.jobSubmitEntered && !session.remoteJobId) {
      session.status = 'cancelling';
      session.activeUploadAbort?.abort(new Error('用户取消上传'));
      session.logTail.push('[trainer-hub] 已发送中断上传信号，等待上传协程退出…');
      return this.emitSession(session);
    }

    // R1-15: Entered `POST /ai-toolkit/jobs` creation phase (or uncertain create response) before `remoteJobId` returned!
    if (
      (session.jobSubmitEntered || session.jobOutcomeUncertain) &&
      !session.remoteJobId &&
      session.clientJobKey &&
      session.remoteWorkerBaseUrl
    ) {
      return await this.cancelByClientJobKey(session);
    }

    // Not yet submitted to any remote worker (draft/grid/awaiting_manual_approval) -> safe local cancel
    if (!session.remoteJobId || !session.remoteWorkerBaseUrl) {
      const timer = this.pollTimers.get(session.sessionId);
      if (timer) {
        clearTimeout(timer);
        this.pollTimers.delete(session.sessionId);
      }
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'cancelled';
      session.etaSeconds = 0;
      session.errorZh = null;
      session.logTail.push('[trainer-hub] 已取消本地炼丹草稿会话（未启动远端任务）。');
      return this.emitSession(session);
    }

    // Remote job exists -> enter `cancelling` while KEEPING poll loop alive until remote confirms terminal state!
    session.status = 'cancelling';
    session.logTail.push(
      `[trainer-hub] 正在向远端 Worker 发送中止请求（remoteJobId=${session.remoteJobId}），等待远端确认终态…`,
    );
    this.emitSession(session);

    try {
      const resp = await performSafeHttpRequest({
        url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/${encodeURIComponent(session.remoteJobId)}/cancel`,
        method: 'POST',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: this.cancelTimeoutMs,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });

      const bodyBuf = await readSafeStreamToBuffer(resp, 512 * 1024, {
        totalTimeoutMs: this.cancelTimeoutMs,
      }).catch(() => Buffer.alloc(0));

      // Check if concurrent poll already settled the session to a real terminal state
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }

      if (resp.status < 200 || resp.status >= 300) {
        const detail = bodyBuf.toString('utf8').slice(0, 140);
        session.status = 'cancelling';
        session.errorZh = `远端取消请求失败（HTTP ${resp.status}${detail ? `: ${detail}` : ''}），远端 GPU 任务可能仍在运行计费！系统将继续轮询直至远端确认终态，请重试中止或检查云端控制台。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      let remoteStatus = 'cancelling';
      let parsedDirectCancel: Record<string, unknown> = {};
      if (bodyBuf.length > 0) {
        try {
          parsedDirectCancel = asRecord(JSON.parse(bodyBuf.toString('utf8')) as unknown);
          if (typeof parsedDirectCancel.status === 'string' && parsedDirectCancel.status.trim()) {
            remoteStatus = parsedDirectCancel.status.trim().toLowerCase();
          }
        } catch {
          // treat non-JSON 2xx as async cancelling pending poll confirmation
        }
      }

      if (remoteStatus === 'cancelled') {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已确认中止训练任务。');
        return this.emitSession(session);
      }

      if (remoteStatus === 'completed') {
        await this.recoverCompletedJobFromCancelReceipt(session, parsedDirectCancel);
        return this.buildSnapshot(session);
      }

      if (remoteStatus === 'failed') {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh = '远端任务已处于失败终态。';
        return this.emitSession(session);
      }

      // Async cancellation accepted (`cancelling` / `running`) -> keep polling until confirmed
      session.status = 'cancelling';
      session.errorZh = null;
      session.logTail.push('[trainer-hub] 远端已受理取消信号，持续轮询直至确认停止计费…');
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    } catch (err) {
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      session.status = 'cancelling';
      session.errorZh = `远端取消请求超时或网络失败（${errMsg}），远端 GPU 可能仍在运行计费！系统将继续轮询直至远端确认终态，请重试中止或检查云端控制台。`;
      session.logTail.push(`[WARN] ${session.errorZh}`);
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    }
  }

  /**
   * One-click verification canvas builder after `.safetensors` lands in `ComfyUI-Shared`.
   * R1-17: Refuses to mount a superseded artifact whose disk path has been overwritten by a newer session!
   */
  buildVerificationCanvasForSession(params: {
    readonly sessionId?: string;
    readonly currentGateMode: ExecutionGateMode;
    readonly strengthModel?: number;
  }): {
    readonly session: TrainingSessionSnapshot;
    readonly workspace: ScratchWorkspaceAst;
    readonly compiled: CompileOutput;
    readonly mountedBlockId: string;
    readonly promptBlockId: string;
    readonly relativeLoraPath: string;
    readonly triggerWord: string;
    readonly baseArch: Exclude<ModelArch, 'universal'>;
    readonly summaryZh: string;
  } {
    const session = this.ensureSession(params.sessionId);
    if (!session.artifact || session.status !== 'completed') {
      throw new TrainerHubError(
        'ARTIFACT_NOT_READY',
        '训练产物尚未完成 .safetensors 校验落盘，暂不可生成验收画布。',
        409,
      );
    }

    const normPathKey = this.normalizeArtifactPathKey(session.artifact.absolutePath);
    const localOwner = this.installedSha256ByPath.get(normPathKey);
    const sharedOwner = getCommittedWeightRecord(session.artifact.absolutePath);
    const activeSha = sharedOwner?.sha256 ?? localOwner?.sha256;
    const activeOwnerId = sharedOwner?.ownerId ?? localOwner?.sessionId;
    let diskShaMismatch = false;
    try {
      const liveBytes = readFileSync(session.artifact.absolutePath);
      const liveSha = createHash('sha256').update(liveBytes).digest('hex');
      if (liveSha !== session.artifact.sha256) {
        diskShaMismatch = true;
      }
    } catch {
      diskShaMismatch = true;
    }
    const isStaleSha = Boolean((activeSha && activeSha !== session.artifact.sha256) || diskShaMismatch);

    if (session.artifact.superseded === true || isStaleSha) {
      if (!session.artifact.superseded) {
        session.artifact = {
          ...session.artifact,
          superseded: true,
          ...(activeOwnerId ? { supersededBySessionId: activeOwnerId } : {}),
          supersededAt: new Date(this.now()).toISOString(),
        };
        this.emitSession(session);
      }
      throw new TrainerHubError(
        'ARTIFACT_SUPERSEDED',
        `该会话产物（sha256=${session.artifact.sha256.slice(0, 12)}…）已被同名新权重覆盖替换（superseded），禁止错挂旧摘要验收画布；请改用最新权重产物。`,
        409,
      );
    }

    const built = buildVerificationCanvasWorkspace({
      baseArch: session.artifact.baseArch,
      relativeLoraPath: session.artifact.relativeLoraPath,
      triggerWord: session.artifact.triggerWord,
      gateMode: params.currentGateMode,
      expectedLoraSha256: session.artifact.sha256,
      sourceTrainingSessionId: session.sessionId,
      ...(params.strengthModel !== undefined ? { strengthModel: params.strengthModel } : {}),
    });

    session.artifact = {
      ...session.artifact,
      verificationCanvasBuilt: true,
    };
    const updatedSession = this.emitSession(session);

    return {
      session: updatedSession,
      workspace: built.workspace,
      compiled: built.compiled,
      mountedBlockId: built.mountedBlockId,
      promptBlockId: built.promptBlockId,
      relativeLoraPath: session.artifact.relativeLoraPath,
      triggerWord: session.artifact.triggerWord,
      baseArch: session.artifact.baseArch,
      summaryZh: built.summaryZh,
    };
  }

  waitForSessionSettlement(
    sessionId: string,
    timeoutMs = 10_000,
  ): Promise<TrainingSessionSnapshot> {
    const internal = this.sessions.get(sessionId);
    if (!internal) {
      return Promise.reject(
        new TrainerHubError('SESSION_NOT_FOUND', `未找到炼丹会话：${sessionId}`, 404),
      );
    }
    if (this.isDefinitivelyTerminal(internal)) {
      return Promise.resolve(this.buildSnapshot(internal));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.settlementWaiters.get(sessionId);
        if (list) {
          this.settlementWaiters.set(
            sessionId,
            list.filter((fn) => fn !== onSettled),
          );
        }
        reject(new Error(`Timed out waiting for training session ${sessionId} to settle`));
      }, timeoutMs);

      const onSettled = (snap: TrainingSessionSnapshot) => {
        clearTimeout(timer);
        resolve(snap);
      };

      const existing = this.settlementWaiters.get(sessionId) ?? [];
      existing.push(onSettled);
      this.settlementWaiters.set(sessionId, existing);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeWeightRegistry();
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer);
    }
    this.pollTimers.clear();
    this.settlementWaiters.clear();
  }
}

import { exportBundle } from './colab-bundle-exporter.js';
