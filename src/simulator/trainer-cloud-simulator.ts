import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelArch, TrainingCloudProviderId } from '../shared/types.js';
import { createValidSafetensorsBuffer } from './lora-hub-simulator.js';
import { encodeDeterministicPng } from './png-generator.js';

export type SimulatedTrainingFaultKind =
  | 'none'
  | 'pickle_ckpt'
  | 'html_disguised'
  | 'tampered_sha256'
  | 'training_fail';

export type SimulatedCancelFaultKind =
  | 'none'
  | 'http_500'
  | 'timeout'
  | 'async_pending'
  | 'race_complete';

export interface TrainerCloudSimulatorOptions {
  /** Milliseconds between simulated ai-toolkit progress ticks (default 45ms). */
  readonly stepDelayMs?: number;
  /** Number of discrete ticks from start to completion (default 6). */
  readonly totalSimTicks?: number;
  /** Optional fault mode to test post-training `.safetensors` security gates & error recovery. */
  readonly faultKind?: SimulatedTrainingFaultKind;
  /** Optional dynamic fault selector. */
  readonly getFaultKind?: () => SimulatedTrainingFaultKind;
  /** Optional remote cancel fault mode for R1-15 verification. */
  readonly cancelFaultKind?: SimulatedCancelFaultKind;
  readonly getCancelFaultKind?: () => SimulatedCancelFaultKind;
}

export interface UploadedSimulatedDatasetFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly caption: string;
  readonly sha256: string;
  readonly bytes: Buffer;
}

export interface UploadedSimulatedDataset {
  readonly datasetId: string;
  readonly datasetPath: string;
  readonly sessionId: string;
  readonly ticketId: string;
  readonly bundleSha256: string;
  readonly files: readonly UploadedSimulatedDatasetFile[];
  readonly totalBytes: number;
}

interface SimulatedCloudJob {
  readonly remoteJobId: string;
  readonly sessionId: string;
  readonly datasetId: string;
  readonly providerId: TrainingCloudProviderId;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly triggerWord: string;
  readonly loraSlug: string;
  readonly totalSteps: number;
  readonly loraRank: number;
  readonly aiToolkitYaml: string;
  status: 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
  progressStep: number;
  currentLoss: number;
  etaSeconds: number;
  logTail: string[];
  artifactFilename?: string;
  artifactBuffer?: Buffer;
  artifactSha256?: string;
  errorMessage?: string;
  timer?: ReturnType<typeof setInterval>;
}

const MULTIVIEW_ANGLES_ZH = [
  { key: 'front_closeup', label: '正面特写', krea: 'front-facing close-up portrait with soft natural rim light', danbooru: '1girl, portrait, facing viewer, looking at viewer, soft rim light' },
  { key: 'three_quarter_left', label: '左侧 3/4 视角', krea: 'three-quarter left view, subtle volumetric cinema lighting, 50mm lens', danbooru: '1girl, three-quarter view, looking left, delicate painterly shading' },
  { key: 'three_quarter_right', label: '右侧 3/4 视角', krea: 'three-quarter right view, warm golden hour backlight and fine texture', danbooru: '1girl, three-quarter view, looking right, warm sunlight, luminous hair' },
  { key: 'side_profile', label: '纯侧颜轮廓', krea: 'clean side profile silhouette against atmospheric film bokeh', danbooru: '1girl, profile, upper body, crisp lineart, atmospheric glow' },
  { key: 'medium_shot', label: '半身环境光影', krea: 'medium waist-up shot on 35mm Kodak Vision3 film, balanced shadows', danbooru: '1girl, cowboy shot, atmospheric lighting, intricate outfit details' },
  { key: 'full_body_pose', label: '全身动态构图', krea: 'full body natural stance with subtle lens flare and crisp depth', danbooru: '1girl, full body, dynamic pose, detailed background, best quality' },
  { key: 'over_shoulder', label: '回眸过肩视角', krea: 'over-the-shoulder glance with specular highlight on hair and cheek', danbooru: '1girl, looking back, over shoulder, sparkling eyes, fine brushwork' },
  { key: 'low_angle', label: '低机位电影构图', krea: 'low-angle cinematic medium shot with rich contrast and rim lighting', danbooru: '1girl, from below, dramatic lighting, flowing hair, vivid colors' },
  { key: 'high_angle', label: '微俯拍细腻光线', krea: 'slightly elevated angle portrait with soft diffused studio key light', danbooru: '1girl, from above, soft focus background, translucent watercolor edge' },
  { key: 'back_rim', label: '背影轮廓逆光', krea: 'back view with glowing atmospheric rimlight and natural proportions', danbooru: '1girl, from behind, backlit silhouette, luminous aura, masterpiece' },
] as const;

const WEB_REF_THEMES = [
  { key: 'editorial_studio', krea: 'editorial studio lighting shot with crisp micro-contrast and clean composition', danbooru: 'masterpiece, best quality, official art style, crisp shading, clean composition' },
  { key: 'natural_daylight', krea: 'natural window daylight photography with authentic skin and fabric grain', danbooru: 'masterpiece, best quality, sunlit indoor scene, soft gradients, fine detail' },
  { key: 'dusk_atmosphere', krea: 'twilight blue-hour scene with subtle warm practical accent light', danbooru: 'masterpiece, best quality, twilight sky, glowing reflections, delicate palette' },
  { key: 'cinema_shallow_dof', krea: 'cinematic anamorphic shallow depth of field with organic lens bokeh', danbooru: 'masterpiece, best quality, depth of field, bokeh lights, expressive eyes' },
  { key: 'painterly_texture', krea: 'rich tonal roll-off and tactile material surfaces under directional light', danbooru: 'masterpiece, best quality, delicate painterly brushstrokes, detailed texture' },
  { key: 'minimal_backdrop', krea: 'clean minimal neutral backdrop emphasizing subject silhouette and form', danbooru: 'masterpiece, best quality, simple background, sharp subject focus' },
] as const;

/**
 * Physically isolated loopback HTTP twin of remote `ai-toolkit` cloud training workers
 * (RunPod / AutoDL / Modal / Custom Worker) and multi-source dataset collectors.
 *
 * Lives strictly under `src/simulator/` (PROJECT_RULES.md §5 & ARCHITECTURE.md §9) so
 * production host modules (`src/host/trainer-hub.ts`) contain zero hardcoded fake catalogs or stub jobs.
 */
export class TrainerCloudSimulator {
  private readonly stepDelayMs: number;
  private readonly totalSimTicks: number;
  private faultKind: SimulatedTrainingFaultKind;
  private readonly getFaultKindFn?: () => SimulatedTrainingFaultKind;
  private cancelFaultKind: SimulatedCancelFaultKind;
  private readonly getCancelFaultKindFn?: () => SimulatedCancelFaultKind;
  private readonly jobs = new Map<string, SimulatedCloudJob>();
  private readonly uploadedDatasets = new Map<string, UploadedSimulatedDataset>();
  private lastUploadedDatasetId: string | null = null;
  private server: http.Server | null = null;
  private boundPort = 0;
  private jobCounter = 0;
  private datasetCounter = 0;

  constructor(options: TrainerCloudSimulatorOptions = {}) {
    this.stepDelayMs = Math.max(10, options.stepDelayMs ?? 45);
    this.totalSimTicks = Math.max(2, Math.min(24, options.totalSimTicks ?? 6));
    this.faultKind = options.faultKind ?? 'none';
    if (options.getFaultKind) {
      this.getFaultKindFn = options.getFaultKind;
    }
    this.cancelFaultKind = options.cancelFaultKind ?? 'none';
    if (options.getCancelFaultKind) {
      this.getCancelFaultKindFn = options.getCancelFaultKind;
    }
  }

  setFaultKind(faultKind: SimulatedTrainingFaultKind): void {
    this.faultKind = faultKind;
  }

  setCancelFaultKind(cancelFaultKind: SimulatedCancelFaultKind): void {
    this.cancelFaultKind = cancelFaultKind;
  }

  private resolveFaultKind(): SimulatedTrainingFaultKind {
    return this.getFaultKindFn ? this.getFaultKindFn() : this.faultKind;
  }

  private resolveCancelFaultKind(): SimulatedCancelFaultKind {
    return this.getCancelFaultKindFn ? this.getCancelFaultKindFn() : this.cancelFaultKind;
  }

  getUploadedDataset(datasetId: string): UploadedSimulatedDataset | undefined {
    return this.uploadedDatasets.get(datasetId);
  }

  getLastUploadedDataset(): UploadedSimulatedDataset | null {
    return this.lastUploadedDatasetId
      ? (this.uploadedDatasets.get(this.lastUploadedDatasetId) ?? null)
      : null;
  }

  getJob(remoteJobId: string): Readonly<SimulatedCloudJob> | undefined {
    return this.jobs.get(remoteJobId);
  }

  get baseUrl(): string {
    if (!this.server || this.boundPort <= 0) {
      throw new Error('TrainerCloudSimulator has not been started');
    }
    return `http://127.0.0.1:${this.boundPort}`;
  }

  async start(): Promise<{ readonly baseUrl: string; readonly port: number }> {
    if (this.server && this.boundPort > 0) {
      return { baseUrl: this.baseUrl, port: this.boundPort };
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind TrainerCloudSimulator ephemeral loopback port');
    }
    this.server = server;
    this.boundPort = addr.port;
    return { baseUrl: this.baseUrl, port: this.boundPort };
  }

  async stop(): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.timer) {
        clearInterval(job.timer);
        job.timer = undefined;
      }
    }
    this.jobs.clear();
    this.uploadedDatasets.clear();
    this.lastUploadedDatasetId = null;
    if (!this.server) return;
    const closing = this.server;
    this.server = null;
    this.boundPort = 0;
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
    });
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }

  private buildCollectedImages(params: {
    readonly source: 'ai_web_ref' | 'local_synth_multiview';
    readonly baseArch: Exclude<ModelArch, 'universal'>;
    readonly triggerWord: string;
    readonly query: string;
    readonly count: number;
    readonly seedOffset: number;
  }) {
    const items: Array<{
      readonly filename: string;
      readonly width: number;
      readonly height: number;
      readonly caption: string;
      readonly qualityScore: number;
      readonly pngBase64: string;
    }> = [];

    const cleanTrigger = params.triggerWord.trim() || 'custom_style';
    const rawQuery = params.query.trim();
    const extraQuery =
      rawQuery && rawQuery.toLowerCase() !== cleanTrigger.toLowerCase() ? rawQuery : '';
    const isKrea = params.baseArch === 'krea2';

    for (let i = 0; i < params.count; i += 1) {
      const seed = 4100 + params.seedOffset * 37 + i * 19;
      if (params.source === 'local_synth_multiview') {
        const angle = MULTIVIEW_ANGLES_ZH[i % MULTIVIEW_ANGLES_ZH.length]!;
        // Render compact crisp deterministic PNG (96x128 or 128x96) and report realistic dataset crop buckets
        const portrait = i % 3 !== 2;
        const pngBuf = encodeDeterministicPng({
          width: portrait ? 96 : 128,
          height: portrait ? 128 : 96,
          step: 12,
          totalSteps: 12,
          seed,
          arch: params.baseArch,
        });
        const caption = isKrea
          ? [cleanTrigger, extraQuery, angle.krea, 'consistent subject identity']
              .filter(Boolean)
              .join(', ')
          : [cleanTrigger, angle.danbooru, extraQuery].filter(Boolean).join(', ');
        items.push({
          filename: `synth_${angle.key}_${String(i + 1).padStart(2, '0')}.png`,
          width: portrait ? 1024 : 1536,
          height: portrait ? 1536 : 1024,
          caption,
          qualityScore: 90 + (i % 8),
          pngBase64: pngBuf.toString('base64'),
        });
      } else {
        const theme = WEB_REF_THEMES[i % WEB_REF_THEMES.length]!;
        const square = i % 2 === 0;
        const pngBuf = encodeDeterministicPng({
          width: square ? 112 : 96,
          height: square ? 112 : 128,
          step: 12,
          totalSteps: 12,
          seed: seed + 700,
          arch: params.baseArch,
        });
        const caption = isKrea
          ? [cleanTrigger, extraQuery, theme.krea].filter(Boolean).join(', ')
          : [cleanTrigger, theme.danbooru, extraQuery].filter(Boolean).join(', ');
        items.push({
          filename: `webref_${theme.key}_${String(i + 1).padStart(2, '0')}.png`,
          width: square ? 1024 : 896,
          height: square ? 1024 : 1152,
          caption,
          qualityScore: 84 + (i % 13),
          pngBase64: pngBuf.toString('base64'),
        });
      }
    }

    return items;
  }

  private finalizeJobArtifact(job: SimulatedCloudJob): void {
    const fault = this.resolveFaultKind();
    if (fault === 'training_fail') {
      job.status = 'failed';
      job.etaSeconds = 0;
      job.errorMessage = 'Simulated cloud GPU worker interrupted during optimizer step (CUDA OOM test)';
      job.logTail.push(`[ERROR] ${job.errorMessage}`);
      return;
    }

    const baseSafeName = `${job.loraSlug}.safetensors`;
    if (fault === 'pickle_ckpt') {
      job.artifactFilename = `${job.loraSlug}.ckpt`;
      // Python pickle protocol header bytes
      job.artifactBuffer = Buffer.from([0x80, 0x04, 0x95, 0x20, 0x00, 0x00, 0x00, 0x00, 0x7d, 0x94]);
      job.artifactSha256 = createHash('sha256').update(job.artifactBuffer).digest('hex');
    } else if (fault === 'html_disguised') {
      job.artifactFilename = baseSafeName;
      job.artifactBuffer = Buffer.from('<!DOCTYPE html><html><body>403 Cloud Bucket Expired</body></html>', 'utf8');
      job.artifactSha256 = createHash('sha256').update(job.artifactBuffer).digest('hex');
    } else {
      const built = createValidSafetensorsBuffer({
        metadata: {
          trainer: 'ostris/ai-toolkit',
          base_arch: job.baseArch,
          trigger_word: job.triggerWord,
          lora_rank: String(job.loraRank),
          steps: String(job.totalSteps),
          provider: job.providerId,
        },
        tensorByteLength: 512,
      });
      job.artifactFilename = baseSafeName;
      job.artifactBuffer = built.buffer;
      job.artifactSha256 =
        fault === 'tampered_sha256'
          ? 'deadbeef00000000000000000000000000000000000000000000000000000000'
          : built.sha256;
    }

    job.status = 'completed';
    job.progressStep = job.totalSteps;
    job.etaSeconds = 0;
    job.logTail.push(
      `[ai-toolkit] Saved checkpoint artifact ${job.artifactFilename} (${job.artifactBuffer.length} bytes, sha256=${job.artifactSha256.slice(0, 12)}…)`,
    );
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = urlObj.pathname;

    if (method === 'GET' && pathname === '/health') {
      this.sendJson(res, 200, {
        ok: true,
        worker: 'ai-toolkit-cloud-twin',
        gpus: ['RTX 4090 24GB', 'RTX 4090D 24GB', 'A100 40GB'],
      });
      return;
    }

    if (method === 'POST' && pathname === '/ai-toolkit/datasets/collect') {
      const body = await this.readJsonBody(req);
      const source =
        body.source === 'local_synth_multiview' ? 'local_synth_multiview' : 'ai_web_ref';
      const baseArch: Exclude<ModelArch, 'universal'> =
        body.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
      const triggerWord = typeof body.triggerWord === 'string' ? body.triggerWord : 'custom_style';
      const query = typeof body.query === 'string' ? body.query : triggerWord;
      const count =
        typeof body.count === 'number' && Number.isFinite(body.count)
          ? Math.max(1, Math.min(30, Math.trunc(body.count)))
          : source === 'local_synth_multiview'
            ? 8
            : 12;
      const seedOffset =
        typeof body.seedOffset === 'number' && Number.isFinite(body.seedOffset)
          ? Math.trunc(body.seedOffset)
          : 0;

      const items = this.buildCollectedImages({
        source,
        baseArch,
        triggerWord,
        query,
        count,
        seedOffset,
      });
      this.sendJson(res, 200, { ok: true, source, baseArch, items });
      return;
    }

    if (method === 'POST' && pathname === '/ai-toolkit/datasets/upload') {
      const body = await this.readJsonBody(req);
      const rawFiles = Array.isArray(body.files) ? body.files : [];
      if (rawFiles.length === 0) {
        this.sendJson(res, 400, { ok: false, error: 'Uploaded dataset bundle must contain at least 1 image' });
        return;
      }

      const files: UploadedSimulatedDatasetFile[] = [];
      let totalBytes = 0;
      for (const rawEntry of rawFiles) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          this.sendJson(res, 400, { ok: false, error: 'Invalid dataset file entry' });
          return;
        }
        const entry = rawEntry as Record<string, unknown>;
        const filename = typeof entry.filename === 'string' ? entry.filename.trim() : '';
        const contentBase64 = typeof entry.contentBase64 === 'string' ? entry.contentBase64 : '';
        const expectedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
        if (!filename || !contentBase64) {
          this.sendJson(res, 400, { ok: false, error: `Missing image bytes for ${filename || 'entry'}` });
          return;
        }
        const bytes = Buffer.from(contentBase64, 'base64');
        if (bytes.length < 16) {
          this.sendJson(res, 400, { ok: false, error: `Corrupted image payload for ${filename}` });
          return;
        }
        const actualSha = createHash('sha256').update(bytes).digest('hex');
        if (expectedSha && expectedSha !== actualSha) {
          this.sendJson(res, 422, { ok: false, error: `SHA-256 mismatch for uploaded image ${filename}` });
          return;
        }
        totalBytes += bytes.length;
        files.push({
          filename,
          mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : 'image/png',
          width: typeof entry.width === 'number' ? entry.width : 0,
          height: typeof entry.height === 'number' ? entry.height : 0,
          caption: typeof entry.caption === 'string' ? entry.caption : '',
          sha256: actualSha,
          bytes,
        });
      }

      this.datasetCounter += 1;
      const datasetId = `ds_${Date.now().toString(36)}_${this.datasetCounter}`;
      const datasetPath = `remote_datasets/${datasetId}`;
      const record: UploadedSimulatedDataset = {
        datasetId,
        datasetPath,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : 'session',
        ticketId: typeof body.ticketId === 'string' ? body.ticketId : '',
        bundleSha256: typeof body.bundleSha256 === 'string' ? body.bundleSha256 : '',
        files,
        totalBytes,
      };
      this.uploadedDatasets.set(datasetId, record);
      this.lastUploadedDatasetId = datasetId;
      this.sendJson(res, 200, {
        ok: true,
        datasetId,
        datasetPath,
        fileCount: files.length,
        totalBytes,
      });
      return;
    }

    if (method === 'POST' && pathname === '/ai-toolkit/jobs') {
      const body = await this.readJsonBody(req);
      const aiToolkitYaml = typeof body.aiToolkitYaml === 'string' ? body.aiToolkitYaml : '';
      if (!aiToolkitYaml.includes('job: extension') || !aiToolkitYaml.includes('sd_trainer')) {
        this.sendJson(res, 400, { ok: false, error: 'Invalid ai-toolkit YAML payload' });
        return;
      }

      const datasetId = typeof body.datasetId === 'string' ? body.datasetId.trim() : '';
      const uploadedDataset = datasetId ? this.uploadedDatasets.get(datasetId) : undefined;
      if (!uploadedDataset || uploadedDataset.files.length === 0) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'Remote cloud worker requires an uploaded datasetId (cannot read host filesystem paths)',
        });
        return;
      }

      this.jobCounter += 1;
      const remoteJobId = `aitk-${Date.now().toString(36)}-${this.jobCounter}`;
      const baseArch: Exclude<ModelArch, 'universal'> =
        body.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
      const providerId: TrainingCloudProviderId =
        body.providerId === 'autodl' ||
        body.providerId === 'modal' ||
        body.providerId === 'custom_worker'
          ? body.providerId
          : 'runpod';
      const triggerWord =
        typeof body.triggerWord === 'string' && body.triggerWord.trim()
          ? body.triggerWord.trim()
          : 'custom_style';
      const loraSlug =
        typeof body.loraSlug === 'string' && body.loraSlug.trim()
          ? body.loraSlug.trim()
          : `${baseArch}_${triggerWord.replace(/[^a-zA-Z0-9_-]/g, '_') || 'lora'}`;
      const totalSteps =
        typeof body.steps === 'number' && Number.isFinite(body.steps)
          ? Math.max(100, Math.trunc(body.steps))
          : 1200;
      const loraRank =
        typeof body.loraRank === 'number' && Number.isFinite(body.loraRank)
          ? Math.max(4, Math.trunc(body.loraRank))
          : 16;

      const job: SimulatedCloudJob = {
        remoteJobId,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : 'session',
        datasetId,
        providerId,
        baseArch,
        triggerWord,
        loraSlug,
        totalSteps,
        loraRank,
        aiToolkitYaml,
        status: 'running',
        progressStep: 0,
        currentLoss: 0.42,
        etaSeconds: Math.round((totalSteps / 1200) * 1400),
        logTail: [
          `[ai-toolkit] Provisioned ${providerId.toUpperCase()} worker for arch=${baseArch}, rank=${loraRank}, steps=${totalSteps}`,
          `[ai-toolkit] Mounted remote immutable dataset ${datasetId} (${uploadedDataset.files.length} images, ${uploadedDataset.totalBytes} bytes) & trigger_word="${triggerWord}"`,
        ],
      };

      let tick = 0;
      job.timer = setInterval(() => {
        if (job.status !== 'running' && job.status !== 'cancelling') {
          if (job.timer) {
            clearInterval(job.timer);
            job.timer = undefined;
          }
          return;
        }
        if (job.status === 'cancelling') {
          if (job.timer) {
            clearInterval(job.timer);
            job.timer = undefined;
          }
          job.status = 'cancelled';
          job.etaSeconds = 0;
          job.logTail.push('[ai-toolkit] Remote worker drained checkpoint and confirmed cancellation.');
          return;
        }
        tick += 1;
        const ratio = Math.min(1, tick / this.totalSimTicks);
        job.progressStep = Math.min(job.totalSteps, Math.round(job.totalSteps * ratio));
        job.currentLoss = Math.round((0.42 - 0.31 * Math.pow(ratio, 0.72)) * 10000) / 10000;
        job.etaSeconds = Math.max(0, Math.round((1 - ratio) * (job.totalSteps / 1200) * 1400));
        job.logTail.push(
          `[ai-toolkit] step ${job.progressStep}/${job.totalSteps} | loss=${job.currentLoss.toFixed(4)} | lr=${baseArch === 'krea2' ? '1.0e-4' : '1.5e-4'}`,
        );
        if (job.logTail.length > 24) {
          job.logTail.splice(0, job.logTail.length - 24);
        }

        if (tick >= this.totalSimTicks) {
          if (job.timer) {
            clearInterval(job.timer);
            job.timer = undefined;
          }
          this.finalizeJobArtifact(job);
        }
      }, this.stepDelayMs);

      this.jobs.set(remoteJobId, job);
      this.sendJson(res, 200, {
        ok: true,
        remoteJobId,
        datasetId,
        status: job.status,
      });
      return;
    }

    const jobMatch = /^\/ai-toolkit\/jobs\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && jobMatch) {
      const remoteJobId = decodeURIComponent(jobMatch[1] ?? '');
      const job = this.jobs.get(remoteJobId);
      if (!job) {
        this.sendJson(res, 404, { ok: false, error: 'Simulated training job not found' });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        remoteJobId: job.remoteJobId,
        datasetId: job.datasetId,
        status: job.status,
        progressStep: job.progressStep,
        totalSteps: job.totalSteps,
        currentLoss: job.currentLoss,
        etaSeconds: job.etaSeconds,
        logTail: [...job.logTail],
        ...(job.errorMessage ? { error: job.errorMessage } : {}),
        ...(job.status === 'completed' && job.artifactFilename && job.artifactBuffer
          ? {
              artifact: {
                filename: job.artifactFilename,
                downloadUrl: `${this.baseUrl}/ai-toolkit/artifacts/${encodeURIComponent(job.remoteJobId)}/${encodeURIComponent(job.artifactFilename)}`,
                sha256: job.artifactSha256,
                sizeBytes: job.artifactBuffer.length,
              },
            }
          : {}),
      });
      return;
    }

    const cancelMatch = /^\/ai-toolkit\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      const remoteJobId = decodeURIComponent(cancelMatch[1] ?? '');
      const job = this.jobs.get(remoteJobId);
      if (!job) {
        this.sendJson(res, 404, { ok: false, error: 'Simulated training job not found' });
        return;
      }
      const cancelFault = this.resolveCancelFaultKind();
      if (cancelFault === 'http_500') {
        this.sendJson(res, 500, {
          ok: false,
          error: 'Simulated remote GPU worker cancel API failure (HTTP 500 — job still billing)',
        });
        return;
      }
      if (cancelFault === 'timeout') {
        // Hold response open until client cancel timeout aborts the connection
        req.once('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (cancelFault === 'race_complete') {
        if (job.timer) {
          clearInterval(job.timer);
          job.timer = undefined;
        }
        if (job.status !== 'completed') {
          this.finalizeJobArtifact(job);
        }
        this.sendJson(res, 200, {
          ok: true,
          remoteJobId,
          status: job.status,
        });
        return;
      }
      if (cancelFault === 'async_pending') {
        job.status = 'cancelling';
        job.logTail.push('[ai-toolkit] Cancel signal accepted; draining worker before confirming cancellation…');
        this.sendJson(res, 202, { ok: true, remoteJobId, status: 'cancelling' });
        return;
      }
      if (job.timer) {
        clearInterval(job.timer);
        job.timer = undefined;
      }
      job.status = 'cancelled';
      job.etaSeconds = 0;
      job.logTail.push('[ai-toolkit] Training job cancelled by user.');
      this.sendJson(res, 200, { ok: true, remoteJobId, status: 'cancelled' });
      return;
    }

    const artifactMatch = /^\/ai-toolkit\/artifacts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && artifactMatch) {
      const remoteJobId = decodeURIComponent(artifactMatch[1] ?? '');
      const job = this.jobs.get(remoteJobId);
      if (!job || !job.artifactBuffer || !job.artifactFilename) {
        this.sendJson(res, 404, { ok: false, error: 'Artifact not ready' });
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-disposition', `attachment; filename="${job.artifactFilename}"`);
      res.setHeader('content-length', String(job.artifactBuffer.length));
      res.end(job.artifactBuffer);
      return;
    }

    this.sendJson(res, 404, { ok: false, error: `Unknown simulator route: ${method} ${pathname}` });
  }
}
