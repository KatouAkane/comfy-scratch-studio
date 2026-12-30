import type {
  ExecutionGateMode,
  ModelArch,
  TrainingArtifactRecord,
  TrainingCloudProviderId,
  TrainingDatasetImage,
  TrainingDatasetSourceKind,
  TrainingJobStatus,
  TrainingSessionSnapshot,
} from '../../shared/index.js';
import type { ComfyClient } from '../comfy-client.js';
import type { AtomicReplaceFsOps, DnsLookupFn } from '../network-security.js';

export const RX9070XT_VRAM_BYTES = 16 * 1024 * 1024 * 1024; // 16 GiB baseline
export const WINDOWS_PAGEFILE_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB tight Windows pagefile baseline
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

export interface InternalDatasetImage extends TrainingDatasetImage {
  readonly diskPath: string;
  readonly mimeType: string;
  readonly captionRevision?: number;
  readonly pendingDelete?: boolean;
}

export interface InternalTrainingSession {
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
