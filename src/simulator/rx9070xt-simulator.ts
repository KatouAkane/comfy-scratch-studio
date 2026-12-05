import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  ComfyNodeSpec,
  ComfyPromptGraph,
  ComfySystemStatsPayload,
  EnvSnapshotManifest,
  ModelArch,
} from '../shared/types.js';
import { DEFAULT_RX9070XT_ENV_SNAPSHOT, readEnvSnapshotFile } from './fixtures/index.js';
import { encodeDeterministicPng } from './png-generator.js';
import { handleWebSocketUpgrade, type WsConnection } from './ws-server.js';

export interface Rx9070XtSimulatorOptions {
  readonly host?: string;
  readonly port?: number;
  readonly stepIntervalMs?: number;
  readonly sandboxSharedDir?: string;
  readonly keepSandboxOnStop?: boolean;
  readonly envSnapshot?: EnvSnapshotManifest;
  readonly onStdoutLine?: (line: string) => void;
}

export interface SilentDeadlockFault {
  readonly afterStep: number;
}

export interface HipRuntimeErrorFault {
  readonly atStep: number;
  readonly message: string;
}

export interface SimulatorTelemetrySnapshot {
  readonly running: boolean;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly sandboxSharedDir: string;
  readonly deadlocked: boolean;
  readonly deadlockNodeId: string | null;
  readonly deadlockReason: string | null;
  readonly modelsLoaded: Exclude<ModelArch, 'universal'> | null;
  readonly freeCallCount: number;
  readonly interruptCallCount: number;
  readonly restartCount: number;
  readonly activePromptId: string | null;
  readonly executedSeeds: readonly number[];
}

interface QueuedPromptEntry {
  readonly number: number;
  readonly promptId: string;
  readonly clientId: string;
  readonly prompt: ComfyPromptGraph;
  readonly extraData: Record<string, unknown>;
}

interface HistoryImageEntry {
  readonly filename: string;
  readonly subfolder: string;
  readonly type: 'output';
}

interface PromptHistoryEntry {
  readonly prompt: readonly [number, string, ComfyPromptGraph, Record<string, unknown>, readonly string[]];
  readonly outputs: Record<string, { readonly images: readonly HistoryImageEntry[] }>;
  readonly status: {
    readonly status_str: 'success' | 'error';
    readonly completed: boolean;
    readonly messages: readonly unknown[];
  };
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body exceeds 4MB limit');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function topologicalSortPrompt(prompt: ComfyPromptGraph): string[] {
  const nodeIds = Object.keys(prompt);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: string[] = [];

  const visit = (nodeId: string): void => {
    if (visited.has(nodeId) || visiting.has(nodeId)) return;
    const node = prompt[nodeId];
    if (!node) return;
    visiting.add(nodeId);
    for (const val of Object.values(node.inputs)) {
      if (Array.isArray(val) && typeof val[0] === 'string' && prompt[val[0]]) {
        visit(val[0]);
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    ordered.push(nodeId);
  };

  for (const id of nodeIds) {
    visit(id);
  }
  return ordered;
}

function detectPromptArch(prompt: ComfyPromptGraph): Exclude<ModelArch, 'universal'> {
  for (const node of Object.values(prompt)) {
    if (
      node.class_type === 'UNETLoader' ||
      node.class_type === 'UnetLoaderGGUF' ||
      node.class_type === 'CLIPLoader' ||
      node.class_type === 'CLIPLoaderGGUF'
    ) {
      return 'krea2';
    }
    const serialized = JSON.stringify(node.inputs).toLowerCase();
    if (serialized.includes('krea2') || serialized.includes('qwen')) {
      return 'krea2';
    }
  }
  return 'illustrious';
}

function extractSeedFromNode(node: ComfyNodeSpec): number | null {
  const raw = node.inputs.seed ?? node.inputs.noise_seed;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.trunc(raw);
  }
  return null;
}

/**
 * Physically isolated high-fidelity ComfyUI Desktop v0.42.1 + AMD Radeon RX 9070 XT 16G
 * digital twin simulator (ARCHITECTURE.md §9 & PROJECT_RULES.md §5).
 */
export class Rx9070XtSimulator {
  private readonly host: string;
  private configuredPort: number;
  private readonly stepIntervalMs: number;
  private readonly keepSandboxOnStop: boolean;
  private readonly onStdoutLine?: (line: string) => void;

  private server: Server | null = null;
  private boundPort = 0;
  private sandboxSharedDir = '';
  private ownsSandboxDir = false;
  private envSnapshot: EnvSnapshotManifest;

  private readonly clients = new Set<WsConnection>();
  private readonly pendingQueue: QueuedPromptEntry[] = [];
  private runningEntry: QueuedPromptEntry | null = null;
  private readonly history = new Map<string, PromptHistoryEntry>();
  private promptCounter = 0;

  private modelsLoaded: Exclude<ModelArch, 'universal'> | null = null;
  private deadlocked = false;
  private deadlockNodeId: string | null = null;
  private deadlockReason: string | null = null;
  private interruptRequested = false;

  private freeCallCount = 0;
  private interruptCallCount = 0;
  private restartCount = 0;
  private readonly executedSeeds: number[] = [];
  private readonly tiledVaeDecodeInvocations: Array<{
    readonly promptId: string;
    readonly nodeId: string;
    readonly nodeClass: 'VAEDecodeTiled' | 'FaceDetailer';
    readonly tileSize: number;
    readonly overlap: number;
  }> = [];

  private silentDeadlockFault: SilentDeadlockFault | null = null;
  private hipTileCrashEnabled = true;
  private hipRuntimeErrorFault: HipRuntimeErrorFault | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private runGeneration = 0;

  constructor(options: Rx9070XtSimulatorOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.configuredPort = options.port ?? 0;
    this.stepIntervalMs = Math.max(1, options.stepIntervalMs ?? 12);
    this.keepSandboxOnStop = options.keepSandboxOnStop ?? false;
    this.onStdoutLine = options.onStdoutLine;
    this.envSnapshot = options.envSnapshot ?? { ...DEFAULT_RX9070XT_ENV_SNAPSHOT };
    if (options.sandboxSharedDir) {
      this.sandboxSharedDir = path.resolve(options.sandboxSharedDir);
      this.ownsSandboxDir = false;
    }
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  get outputDir(): string {
    return path.join(this.sandboxSharedDir, 'output');
  }

  async start(): Promise<{ readonly baseUrl: string; readonly wsUrl: string; readonly port: number }> {
    if (this.server) {
      return { baseUrl: this.baseUrl, wsUrl: this.wsUrl, port: this.boundPort };
    }

    if (!this.sandboxSharedDir) {
      this.sandboxSharedDir = await mkdtemp(path.join(os.tmpdir(), 'comfy-scratch-rx9070xt-'));
      this.ownsSandboxDir = true;
    }
    await mkdir(this.outputDir, { recursive: true });

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on('upgrade', (req, socket, head) => {
      handleWebSocketUpgrade(req, socket, head, (conn) => {
        this.clients.add(conn);
        socket.on('close', () => {
          this.clients.delete(conn);
        });
        // ComfyUI emits an immediate status frame on WS handshake unless wedged in deadlock
        if (!this.deadlocked) {
          conn.sendJson({
            type: 'status',
            data: {
              status: {
                exec_info: {
                  queue_remaining: this.pendingQueue.length + (this.runningEntry ? 1 : 0),
                },
              },
              sid: conn.clientId,
            },
          });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.configuredPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    this.server = server;
    this.boundPort = address.port;
    return { baseUrl: this.baseUrl, wsUrl: this.wsUrl, port: this.boundPort };
  }

  getTiledVaeDecodeInvocations(): ReadonlyArray<{
    readonly promptId: string;
    readonly nodeId: string;
    readonly nodeClass: 'VAEDecodeTiled' | 'FaceDetailer';
    readonly tileSize: number;
    readonly overlap: number;
  }> {
    return [...this.tiledVaeDecodeInvocations];
  }

  async stop(): Promise<void> {
    this.runGeneration += 1;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();
    this.pendingQueue.length = 0;
    this.runningEntry = null;

    if (this.server) {
      const toClose = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        toClose.close(() => resolve());
      });
    }

    if (this.ownsSandboxDir && !this.keepSandboxOnStop && this.sandboxSharedDir) {
      await rm(this.sandboxSharedDir, { recursive: true, force: true }).catch(() => {});
      this.sandboxSharedDir = '';
    }
  }

  /**
   * Simulates Watchdog hard process kill (`taskkill /PID /T /F`) followed by
   * a fresh cold start with cleared VRAM & deadlock state (ARCHITECTURE.md §5.2 & §9.3).
   */
  async killAndRestart(options: { readonly clearFaults?: boolean; readonly preservePort?: boolean } = {}): Promise<void> {
    const previousPort = this.boundPort;
    const preserveSandbox = this.sandboxSharedDir;
    const prevOwns = this.ownsSandboxDir;

    this.runGeneration += 1;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();
    this.pendingQueue.length = 0;
    this.runningEntry = null;

    if (this.server) {
      const toClose = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        toClose.close(() => resolve());
      });
    }

    this.deadlocked = false;
    this.deadlockNodeId = null;
    this.deadlockReason = null;
    this.modelsLoaded = null;
    this.interruptRequested = false;
    if (options.clearFaults ?? true) {
      this.silentDeadlockFault = null;
      this.hipRuntimeErrorFault = null;
    }
    this.restartCount += 1;
    this.sandboxSharedDir = preserveSandbox;
    this.ownsSandboxDir = prevOwns;
    this.configuredPort = options.preservePort ? previousPort : 0;

    await this.start();
  }

  /** Injects a silent ROCm HIP deadlock freezing WS + stdout after `afterStep` (POST /interrupt becomes ineffective). */
  injectSilentDeadlock(options: SilentDeadlockFault): void {
    this.silentDeadlockFault = { afterStep: Math.max(1, Math.trunc(options.afterStep)) };
  }

  /** Arms or disarms RX 9070 XT unsafe VAE tile crash simulation (bare VAEDecode or tile_size < 512 / overlap < 64). */
  injectHipTileCrash(enabled = true): void {
    this.hipTileCrashEnabled = enabled;
  }

  /** Injects an explicit ROCm HIP runtime error (`execution_error` WS event + history error). */
  injectHipRuntimeError(options: { readonly atStep?: number; readonly message?: string } = {}): void {
    this.hipRuntimeErrorFault = {
      atStep: Math.max(1, Math.trunc(options.atStep ?? 1)),
      message:
        options.message ??
        'HIP error: out of memory on AMD Radeon RX 9070 XT (gfx1201, 15.92 GiB VRAM + 8.7 GiB pagefile)',
    };
  }

  clearFaultInjections(): void {
    this.silentDeadlockFault = null;
    this.hipRuntimeErrorFault = null;
    this.hipTileCrashEnabled = true;
  }

  /** Loads a real-machine `env_snapshot.json` from disk or an in-memory manifest. */
  async loadEnvSnapshot(filePathOrManifest: string | EnvSnapshotManifest): Promise<EnvSnapshotManifest> {
    if (typeof filePathOrManifest === 'string') {
      this.envSnapshot = await readEnvSnapshotFile(filePathOrManifest);
    } else {
      this.envSnapshot = { ...filePathOrManifest };
    }
    return this.envSnapshot;
  }

  getEnvSnapshot(): EnvSnapshotManifest {
    return this.envSnapshot;
  }

  getTelemetrySnapshot(): SimulatorTelemetrySnapshot {
    return {
      running: this.server !== null,
      baseUrl: this.baseUrl,
      wsUrl: this.wsUrl,
      sandboxSharedDir: this.sandboxSharedDir,
      deadlocked: this.deadlocked,
      deadlockNodeId: this.deadlockNodeId,
      deadlockReason: this.deadlockReason,
      modelsLoaded: this.modelsLoaded,
      freeCallCount: this.freeCallCount,
      interruptCallCount: this.interruptCallCount,
      restartCount: this.restartCount,
      activePromptId: this.runningEntry?.promptId ?? null,
      executedSeeds: [...this.executedSeeds],
    };
  }

  private buildSystemStats(): ComfySystemStatsPayload {
    const vramTotal = this.envSnapshot.vramTotalBytes;
    const ramTotal = this.envSnapshot.ramTotalBytes;
    const pagefileTotal = this.envSnapshot.pagefileTotalBytes;

    let vramFree = Math.max(0, Math.round(vramTotal * 0.96));
    let torchVramTotal = 0;
    let torchVramFree = 0;
    let ramFree = Math.max(0, Math.round(ramTotal * 0.66));
    let pagefileFree = Math.max(0, Math.round(pagefileTotal * 0.84));

    if (this.modelsLoaded === 'krea2') {
      // Krea 2 Turbo 3-piece = 17.67GB > 15.92GB RX 9070 XT VRAM -> active host RAM/pagefile swap-out
      vramFree = Math.min(vramTotal, Math.round(vramTotal * 0.07));
      torchVramTotal = Math.round(vramTotal * 0.9);
      torchVramFree = Math.round(vramTotal * 0.03);
      ramFree = Math.max(0, Math.round(ramTotal * 0.44));
      pagefileFree = Math.max(0, Math.round(pagefileTotal * 0.53));
    } else if (this.modelsLoaded === 'illustrious') {
      vramFree = Math.max(Math.round(vramTotal * 0.12), vramTotal - Math.min(vramTotal, 7_100_000_000));
      torchVramTotal = Math.min(vramTotal, 7_100_000_000);
      torchVramFree = Math.min(torchVramTotal, 840_000_000);
      ramFree = Math.max(0, Math.round(ramTotal * 0.56));
      pagefileFree = Math.max(0, Math.round(pagefileTotal * 0.74));
    }

    return {
      system: {
        os: 'nt',
        ram_total: ramTotal,
        ram_free: ramFree,
        pagefile_total: pagefileTotal,
        pagefile_free: pagefileFree,
        comfyui_version: this.envSnapshot.comfyuiVersion,
        python_version: this.envSnapshot.pythonVersion,
        pytorch_version: this.envSnapshot.pytorchVersion,
        embedded_python: true,
        argv: [...this.envSnapshot.launchArgs],
      },
      devices: [
        {
          name: this.envSnapshot.gpuDeviceName,
          type: 'cuda',
          index: 0,
          vram_total: vramTotal,
          vram_free: vramFree,
          torch_vram_total: torchVramTotal,
          torch_vram_free: torchVramFree,
        },
      ],
    };
  }

  private buildObjectInfo(): Record<string, unknown> {
    const snap = this.envSnapshot;
    const cnModels =
      snap.controlnetModels && snap.controlnetModels.length > 0
        ? snap.controlnetModels
        : [
            'controlnet-union-sdxl-promax.safetensors',
            'flux-krea-union-controlnet-fp8.safetensors',
          ];
    const customNodeSet = new Set<string>(snap.customNodes ?? []);

    const baseNodes: Record<string, unknown> = {
      UNETLoader: {
        name: 'UNETLoader',
        category: 'advanced/loaders',
        input: {
          required: {
            unet_name: [snap.unetModels],
            weight_dtype: [['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2']],
          },
        },
        output: ['MODEL'],
      },
      CLIPLoader: {
        name: 'CLIPLoader',
        category: 'advanced/loaders',
        input: {
          required: {
            clip_name: [snap.clipModels],
            type: [['krea2', 'qwen_image', 'sdxl', 'stable_diffusion', 'flux']],
          },
        },
        output: ['CLIP'],
      },
      CheckpointLoaderSimple: {
        name: 'CheckpointLoaderSimple',
        category: 'loaders',
        input: {
          required: {
            ckpt_name: [snap.checkpoints],
          },
        },
        output: ['MODEL', 'CLIP', 'VAE'],
      },
      VAELoader: {
        name: 'VAELoader',
        category: 'loaders',
        input: {
          required: {
            vae_name: [snap.vaeModels],
          },
        },
        output: ['VAE'],
      },
      LoraLoader: {
        name: 'LoraLoader',
        category: 'loaders',
        input: {
          required: {
            model: ['MODEL'],
            clip: ['CLIP'],
            lora_name: [snap.loras],
            strength_model: ['FLOAT', { default: 1.0, min: -10.0, max: 10.0 }],
            strength_clip: ['FLOAT', { default: 1.0, min: -10.0, max: 10.0 }],
          },
        },
        output: ['MODEL', 'CLIP'],
      },
      CLIPTextEncode: {
        name: 'CLIPTextEncode',
        category: 'conditioning',
        input: { required: { text: ['STRING', { multiline: true }], clip: ['CLIP'] } },
        output: ['CONDITIONING'],
      },
      ConditioningZeroOut: {
        name: 'ConditioningZeroOut',
        category: 'conditioning',
        input: { required: { conditioning: ['CONDITIONING'] } },
        output: ['CONDITIONING'],
      },
      EmptyLatentImage: {
        name: 'EmptyLatentImage',
        category: 'latent',
        input: {
          required: {
            width: ['INT', { default: 1536, min: 64, max: 4096 }],
            height: ['INT', { default: 864, min: 64, max: 4096 }],
            batch_size: ['INT', { default: 1, min: 1, max: 4 }],
          },
        },
        output: ['LATENT'],
      },
      KSampler: {
        name: 'KSampler',
        category: 'sampling',
        input: {
          required: {
            model: ['MODEL'],
            seed: ['INT', { default: 0, min: 0, max: 0xffffffffffffffff }],
            steps: ['INT', { default: 12, min: 1, max: 100 }],
            cfg: ['FLOAT', { default: 1.0, min: 0.0, max: 30.0 }],
            sampler_name: [['euler', 'euler_ancestral', 'dpmpp_2m', 'dpmpp_2m_sde']],
            scheduler: [['simple', 'normal', 'karras', 'sgm_uniform']],
            positive: ['CONDITIONING'],
            negative: ['CONDITIONING'],
            latent_image: ['LATENT'],
            denoise: ['FLOAT', { default: 1.0, min: 0.0, max: 1.0 }],
          },
        },
        output: ['LATENT'],
      },
      VAEDecodeTiled: {
        name: 'VAEDecodeTiled',
        category: 'latent',
        input: {
          required: {
            samples: ['LATENT'],
            vae: ['VAE'],
            tile_size: ['INT', { default: 512, min: 64, max: 4096 }],
            overlap: ['INT', { default: 64, min: 0, max: 4096 }],
            temporal_size: ['INT', { default: 64, min: 8, max: 4096 }],
            temporal_overlap: ['INT', { default: 8, min: 4, max: 4096 }],
          },
        },
        output: ['IMAGE'],
      },
      VAEDecode: {
        name: 'VAEDecode',
        category: 'latent',
        input: { required: { samples: ['LATENT'], vae: ['VAE'] } },
        output: ['IMAGE'],
      },
      ImageScaleBy: {
        name: 'ImageScaleBy',
        category: 'image/upscaling',
        input: {
          required: {
            image: ['IMAGE'],
            upscale_method: [['lanczos', 'bicubic', 'bilinear', 'area', 'nearest-exact']],
            scale_by: ['FLOAT', { default: 1.5, min: 0.1, max: 8.0 }],
          },
        },
        output: ['IMAGE'],
      },
      UpscaleModelLoader: {
        name: 'UpscaleModelLoader',
        category: 'loaders',
        input: { required: { model_name: [snap.upscaleModels] } },
        output: ['UPSCALE_MODEL'],
      },
      ImageUpscaleWithModel: {
        name: 'ImageUpscaleWithModel',
        category: 'image/upscaling',
        input: { required: { upscale_model: ['UPSCALE_MODEL'], image: ['IMAGE'] } },
        output: ['IMAGE'],
      },
      LoadImage: {
        name: 'LoadImage',
        category: 'image',
        input: { required: { image: [['example.png']] } },
        output: ['IMAGE', 'MASK'],
      },
      LoadImageMask: {
        name: 'LoadImageMask',
        category: 'mask',
        input: { required: { image: [['example.png']], channel: [['alpha', 'red', 'green', 'blue']] } },
        output: ['MASK'],
      },
      VAEEncode: {
        name: 'VAEEncode',
        category: 'latent',
        input: { required: { pixels: ['IMAGE'], vae: ['VAE'] } },
        output: ['LATENT'],
      },
      VAEEncodeForInpaint: {
        name: 'VAEEncodeForInpaint',
        category: 'latent/inpaint',
        input: {
          required: {
            pixels: ['IMAGE'],
            vae: ['VAE'],
            mask: ['MASK'],
            grow_mask_by: ['INT', { default: 6, min: 0, max: 64 }],
          },
        },
        output: ['LATENT'],
      },
      ImageScale: {
        name: 'ImageScale',
        category: 'image/upscaling',
        input: {
          required: {
            image: ['IMAGE'],
            upscale_method: [['lanczos', 'bicubic', 'bilinear', 'area', 'nearest-exact']],
            width: ['INT', { default: 1024, min: 64, max: 4096 }],
            height: ['INT', { default: 1024, min: 64, max: 4096 }],
            crop: [['disabled', 'center']],
          },
        },
        output: ['IMAGE'],
      },
      ImageCrop: {
        name: 'ImageCrop',
        category: 'image/transform',
        input: {
          required: {
            image: ['IMAGE'],
            width: ['INT', { default: 512, min: 64, max: 4096 }],
            height: ['INT', { default: 512, min: 64, max: 4096 }],
            x: ['INT', { default: 0, min: 0, max: 4096 }],
            y: ['INT', { default: 0, min: 0, max: 4096 }],
          },
        },
        output: ['IMAGE'],
      },
      SolidMask: {
        name: 'SolidMask',
        category: 'mask',
        input: {
          required: {
            value: ['FLOAT', { default: 1.0, min: 0.0, max: 1.0 }],
            width: ['INT', { default: 512, min: 1, max: 4096 }],
            height: ['INT', { default: 512, min: 1, max: 4096 }],
          },
        },
        output: ['MASK'],
      },
      FeatherMask: {
        name: 'FeatherMask',
        category: 'mask',
        input: {
          required: {
            mask: ['MASK'],
            left: ['INT', { default: 24, min: 0, max: 512 }],
            top: ['INT', { default: 24, min: 0, max: 512 }],
            right: ['INT', { default: 24, min: 0, max: 512 }],
            bottom: ['INT', { default: 24, min: 0, max: 512 }],
          },
        },
        output: ['MASK'],
      },
      ImageCompositeMasked: {
        name: 'ImageCompositeMasked',
        category: 'mask/compositing',
        input: {
          required: {
            destination: ['IMAGE'],
            source: ['IMAGE'],
            x: ['INT', { default: 0, min: 0, max: 4096 }],
            y: ['INT', { default: 0, min: 0, max: 4096 }],
            resize_source: ['BOOLEAN', { default: false }],
          },
          optional: { mask: ['MASK'] },
        },
        output: ['IMAGE'],
      },
      Canny: {
        name: 'Canny',
        category: 'image/preprocessors',
        input: {
          required: {
            image: ['IMAGE'],
            low_threshold: ['FLOAT', { default: 0.35, min: 0.01, max: 0.99 }],
            high_threshold: ['FLOAT', { default: 0.75, min: 0.01, max: 0.99 }],
          },
        },
        output: ['IMAGE'],
      },
      ControlNetLoader: {
        name: 'ControlNetLoader',
        category: 'loaders',
        input: { required: { control_net_name: [cnModels] } },
        output: ['CONTROL_NET'],
      },
      ControlNetApplyAdvanced: {
        name: 'ControlNetApplyAdvanced',
        category: 'conditioning/controlnet',
        input: {
          required: {
            positive: ['CONDITIONING'],
            negative: ['CONDITIONING'],
            control_net: ['CONTROL_NET'],
            image: ['IMAGE'],
            strength: ['FLOAT', { default: 0.85, min: 0.0, max: 2.0 }],
            start_percent: ['FLOAT', { default: 0.0, min: 0.0, max: 1.0 }],
            end_percent: ['FLOAT', { default: 0.85, min: 0.0, max: 1.0 }],
          },
          optional: { vae: ['VAE'] },
        },
        output: ['CONDITIONING', 'CONDITIONING'],
      },
      SaveImage: {
        name: 'SaveImage',
        category: 'image',
        input: {
          required: {
            images: ['IMAGE'],
            filename_prefix: ['STRING', { default: 'ComfyScratch' }],
          },
        },
        output: [],
      },
    };

    if (customNodeSet.has('comfyui_controlnet_aux')) {
      baseNodes.DWPreprocessor = {
        name: 'DWPreprocessor',
        category: 'ControlNet Preprocessors/Faces and Poses',
        input: { required: { image: ['IMAGE'] } },
        output: ['IMAGE'],
      };
      baseNodes.DepthAnythingV2Preprocessor = {
        name: 'DepthAnythingV2Preprocessor',
        category: 'ControlNet Preprocessors/Normal and Depth Estimators',
        input: { required: { image: ['IMAGE'] } },
        output: ['IMAGE'],
      };
      baseNodes.AnimeLineArtPreprocessor = {
        name: 'AnimeLineArtPreprocessor',
        category: 'ControlNet Preprocessors/Line Extractors',
        input: { required: { image: ['IMAGE'] } },
        output: ['IMAGE'],
      };
    }

    if (customNodeSet.has('comfyui_gguf')) {
      const ggufUnets = [
        ...new Set([
          ...snap.unetModels.filter((m) => m.toLowerCase().endsWith('.gguf')),
          'krea2_turbo_q4_k_m.gguf',
        ]),
      ];
      const ggufClips = snap.clipModels.filter((m) => m.toLowerCase().endsWith('.gguf'));
      baseNodes.UnetLoaderGGUF = {
        name: 'UnetLoaderGGUF',
        category: 'bootleg',
        input: { required: { unet_name: [ggufUnets] } },
        output: ['MODEL'],
      };
      baseNodes.CLIPLoaderGGUF = {
        name: 'CLIPLoaderGGUF',
        category: 'bootleg',
        input: {
          required: {
            clip_name: [ggufClips],
            type: [['krea2', 'qwen_image', 'sdxl', 'stable_diffusion', 'flux']],
          },
        },
        output: ['CLIP'],
      };
    }

    if (customNodeSet.has('comfyui_impact_pack')) {
      baseNodes.UltralyticsDetectorProvider = {
        name: 'UltralyticsDetectorProvider',
        category: 'ImpactPack',
        input: { required: { model_name: [['bbox/face_yolov8m.pt']] } },
        output: ['BBOX_DETECTOR', 'SEGM_DETECTOR'],
      };
      baseNodes.FaceDetailer = {
        name: 'FaceDetailer',
        category: 'ImpactPack/Detailer',
        input: {
          required: { image: ['IMAGE'], model: ['MODEL'] },
          optional: {
            detailer_hook: ['DETAILER_HOOK'],
            tiled_encode: ['BOOLEAN'],
            tiled_decode: ['BOOLEAN'],
          },
        },
        output: ['IMAGE'],
      };
      baseNodes.DetailerAdvancedOptionsHook = {
        name: 'DetailerAdvancedOptionsHook',
        category: 'ImpactPack/Detailer',
        input: {
          required: {
            return_by_cycle_step: ['BOOLEAN'],
            vae_encode_mode: [['inherit', 'disabled', 'tiled']],
            vae_decode_mode: [['inherit', 'disabled', 'tiled']],
            vae_tile_size: ['INT'],
            vae_tile_overlap: ['INT'],
            return_upscaled_crops: ['BOOLEAN'],
          },
        },
        output: ['DETAILER_HOOK'],
      };
    }

    return baseNodes;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      if (method === 'GET' && pathname === '/system_stats') {
        sendJson(res, 200, this.buildSystemStats());
        return;
      }

      if (method === 'GET' && pathname === '/object_info') {
        sendJson(res, 200, this.buildObjectInfo());
        return;
      }

      if (method === 'GET' && pathname.startsWith('/object_info/')) {
        const nodeClass = decodeURIComponent(pathname.slice('/object_info/'.length));
        const allInfo = this.buildObjectInfo();
        if (Object.prototype.hasOwnProperty.call(allInfo, nodeClass)) {
          sendJson(res, 200, { [nodeClass]: allInfo[nodeClass] });
        } else {
          sendJson(res, 200, {});
        }
        return;
      }

      if (method === 'GET' && pathname === '/queue') {
        const formatTuple = (entry: QueuedPromptEntry) => [
          entry.number,
          entry.promptId,
          entry.prompt,
          entry.extraData,
          Object.keys(entry.prompt),
        ];
        sendJson(res, 200, {
          queue_running: this.runningEntry ? [formatTuple(this.runningEntry)] : [],
          queue_pending: this.pendingQueue.map(formatTuple),
        });
        return;
      }

      if (method === 'GET' && pathname === '/history') {
        sendJson(res, 200, Object.fromEntries(this.history.entries()));
        return;
      }

      if (method === 'GET' && pathname.startsWith('/history/')) {
        const promptId = decodeURIComponent(pathname.slice('/history/'.length));
        const entry = this.history.get(promptId);
        sendJson(res, 200, entry ? { [promptId]: entry } : {});
        return;
      }

      if (method === 'GET' && pathname === '/view') {
        const filename = parsedUrl.searchParams.get('filename') ?? '';
        const subfolder = parsedUrl.searchParams.get('subfolder') ?? '';
        if (!filename || filename.includes('..') || subfolder.includes('..')) {
          sendJson(res, 400, { error: 'Invalid filename' });
          return;
        }
        const resolved = path.resolve(this.outputDir, subfolder, filename);
        const rel = path.relative(this.outputDir, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          sendJson(res, 403, { error: 'Path traversal denied' });
          return;
        }
        try {
          const data = await readFile(resolved);
          res.statusCode = 200;
          res.setHeader('content-type', 'image/png');
          res.setHeader('content-length', data.length);
          res.setHeader('cache-control', 'no-store');
          res.end(data);
        } catch {
          sendJson(res, 404, { error: 'Output file not found' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/upload/image') {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > 32 * 1024 * 1024) {
            sendJson(res, 413, { error: 'Upload exceeds 32MB limit' });
            return;
          }
          chunks.push(buf);
        }
        const raw = Buffer.concat(chunks);
        const headStr = raw.subarray(0, Math.min(raw.length, 2048)).toString('latin1');
        const nameMatch = /filename="([^"]+)"/.exec(headStr);
        const subMatch = /name="subfolder"\r\n\r\n([^\r\n]*)/.exec(headStr);
        const filename = path.basename(nameMatch?.[1] ?? `upload_${randomUUID()}.png`);
        const subfolder = (subMatch?.[1] ?? '').replace(/\.\./g, '');
        sendJson(res, 200, { name: filename, subfolder, type: 'input' });
        return;
      }

      if (method === 'POST' && pathname === '/prompt') {
        const body = await readJsonBody(req);
        const prompt = body.prompt as ComfyPromptGraph | undefined;
        if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt) || Object.keys(prompt).length === 0) {
          sendJson(res, 400, { error: 'prompt object is required', node_errors: {} });
          return;
        }
        const promptId = typeof body.prompt_id === 'string' && body.prompt_id ? body.prompt_id : randomUUID();
        const clientId = typeof body.client_id === 'string' ? body.client_id : '';
        const extraData =
          body.extra_data && typeof body.extra_data === 'object' && !Array.isArray(body.extra_data)
            ? (body.extra_data as Record<string, unknown>)
            : {};

        this.promptCounter += 1;
        const entry: QueuedPromptEntry = {
          number: this.promptCounter,
          promptId,
          clientId,
          prompt,
          extraData,
        };
        this.pendingQueue.push(entry);
        this.broadcastStatus();
        this.pumpQueue();

        sendJson(res, 200, {
          prompt_id: promptId,
          number: entry.number,
          node_errors: {},
        });
        return;
      }

      if (method === 'POST' && pathname === '/free') {
        const body = await readJsonBody(req);
        this.freeCallCount += 1;
        if (!this.deadlocked && (body.unload_models === true || body.free_memory === true)) {
          this.modelsLoaded = null;
        }
        res.statusCode = 200;
        res.end();
        return;
      }

      if (method === 'POST' && pathname === '/interrupt') {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const targetPromptId =
          typeof body.prompt_id === 'string' && body.prompt_id.trim()
            ? body.prompt_id.trim()
            : null;
        this.interruptCallCount += 1;
        // Authentic RX 9070 XT behavior: when wedged in ROCm HIP silent deadlock,
        // HTTP /interrupt returns 200 OK but fails to unblock the hung GPU stream!
        if (!this.deadlocked) {
          if (targetPromptId) {
            if (this.runningEntry && this.runningEntry.promptId === targetPromptId) {
              this.interruptRequested = true;
            } else {
              const pendingIdx = this.pendingQueue.findIndex((e) => e.promptId === targetPromptId);
              if (pendingIdx >= 0) {
                const [removed] = this.pendingQueue.splice(pendingIdx, 1);
                if (removed) {
                  this.broadcastJson({
                    type: 'execution_interrupted',
                    data: { prompt_id: removed.promptId },
                  });
                  this.broadcastStatus();
                }
              }
            }
          } else if (this.runningEntry) {
            this.interruptRequested = true;
          }
        }
        res.statusCode = 200;
        res.end();
        return;
      }

      sendJson(res, 404, { error: `Unknown simulator route: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private broadcastJson(payload: unknown): void {
    if (this.deadlocked) return;
    for (const client of this.clients) {
      client.sendJson(payload);
    }
  }

  private broadcastBinaryPreview(pngBytes: Buffer): void {
    if (this.deadlocked) return;
    for (const client of this.clients) {
      client.sendComfyBinaryPreviewPng(pngBytes);
    }
  }

  private broadcastStatus(): void {
    if (this.deadlocked) return;
    this.broadcastJson({
      type: 'status',
      data: {
        status: {
          exec_info: {
            queue_remaining: this.pendingQueue.length + (this.runningEntry ? 1 : 0),
          },
        },
      },
    });
  }

  private enterSilentDeadlock(nodeId: string, reason: string): void {
    this.deadlocked = true;
    this.deadlockNodeId = nodeId;
    this.deadlockReason = reason;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private sleepStep(ms: number, generation: number): Promise<boolean> {
    return new Promise((resolve) => {
      this.activeTimer = setTimeout(() => {
        this.activeTimer = null;
        resolve(this.runGeneration === generation && !this.deadlocked);
      }, ms);
    });
  }

  private pumpQueue(): void {
    if (this.deadlocked || this.runningEntry || this.pendingQueue.length === 0) {
      return;
    }
    const next = this.pendingQueue.shift() ?? null;
    if (!next) return;
    this.runningEntry = next;
    this.interruptRequested = false;
    const generation = this.runGeneration;
    void this.executePrompt(next, generation);
  }

  private async executePrompt(entry: QueuedPromptEntry, generation: number): Promise<void> {
    const arch = detectPromptArch(entry.prompt);
    this.modelsLoaded = arch;
    const orderedNodeIds = topologicalSortPrompt(entry.prompt);
    const outputs: Record<string, { readonly images: readonly HistoryImageEntry[] }> = {};
    let activeSeed = 0;

    this.broadcastJson({
      type: 'execution_start',
      data: { prompt_id: entry.promptId, timestamp: Date.now() },
    });

    for (const nodeId of orderedNodeIds) {
      if (this.runGeneration !== generation || this.deadlocked) return;
      const node = entry.prompt[nodeId];
      if (!node) continue;

      if (this.interruptRequested) {
        this.finishInterrupted(entry);
        return;
      }

      this.broadcastJson({
        type: 'executing',
        data: { node: nodeId, prompt_id: entry.promptId },
      });

      // Check RX 9070 XT Redline 1: unsafe VAE decode triggers ROCm HIP silent deadlock
      if (this.hipTileCrashEnabled) {
        if (node.class_type === 'VAEDecode') {
          this.enterSilentDeadlock(
            nodeId,
            'ROCm HIP silent deadlock: untiled VAEDecode is unsafe on RX 9070 XT 16G',
          );
          return;
        }
        if (node.class_type === 'VAEDecodeTiled') {
          const tileSize = Number(node.inputs.tile_size ?? 0);
          const overlap = Number(node.inputs.overlap ?? 0);
          this.tiledVaeDecodeInvocations.push({
            promptId: entry.promptId,
            nodeId,
            nodeClass: 'VAEDecodeTiled',
            tileSize,
            overlap,
          });
          if (tileSize < 512 || overlap < 64) {
            this.enterSilentDeadlock(
              nodeId,
              `ROCm HIP silent deadlock: VAEDecodeTiled tile_size=${tileSize}, overlap=${overlap} (< 512/64)`,
            );
            return;
          }
        }
        if (node.class_type === 'FaceDetailer') {
          const hookRef = node.inputs.detailer_hook;
          const hookNode =
            Array.isArray(hookRef) && typeof hookRef[0] === 'string'
              ? entry.prompt[hookRef[0]]
              : undefined;
          const tileSize = Number(hookNode?.inputs.vae_tile_size ?? 0);
          const overlap = Number(hookNode?.inputs.vae_tile_overlap ?? 0);
          const hookLocked =
            hookNode?.class_type === 'DetailerAdvancedOptionsHook' &&
            hookNode.inputs.vae_decode_mode === 'tiled' &&
            tileSize === 512 &&
            overlap === 64;
          if (node.inputs.tiled_decode !== true || !hookLocked) {
            this.enterSilentDeadlock(
              nodeId,
              'ROCm HIP silent deadlock: FaceDetailer lacks explicit 512/64 tiled VAE decode contract',
            );
            return;
          }
          this.tiledVaeDecodeInvocations.push({
            promptId: entry.promptId,
            nodeId,
            nodeClass: 'FaceDetailer',
            tileSize,
            overlap,
          });
        }
      }

      if (
        node.class_type === 'KSampler' ||
        node.class_type === 'KSamplerAdvanced' ||
        node.class_type === 'FaceDetailer'
      ) {
        const steps = Math.max(1, Math.min(64, Math.trunc(Number(node.inputs.steps ?? 12))));
        const extractedSeed = extractSeedFromNode(node);
        if (extractedSeed !== null) {
          activeSeed = extractedSeed;
          this.executedSeeds.push(extractedSeed);
        }

        for (let step = 1; step <= steps; step += 1) {
          const keepGoing = await this.sleepStep(this.stepIntervalMs, generation);
          if (!keepGoing) return;

          if (this.interruptRequested) {
            this.finishInterrupted(entry);
            return;
          }

          if (this.hipRuntimeErrorFault && step === this.hipRuntimeErrorFault.atStep) {
            const errMsg = this.hipRuntimeErrorFault.message;
            this.broadcastJson({
              type: 'execution_error',
              data: {
                prompt_id: entry.promptId,
                node_id: nodeId,
                node_type: node.class_type,
                exception_message: errMsg,
                exception_type: 'RuntimeError',
                traceback: ['RuntimeError: ' + errMsg],
              },
            });
            this.history.set(entry.promptId, {
              prompt: [entry.number, entry.promptId, entry.prompt, entry.extraData, orderedNodeIds],
              outputs,
              status: {
                status_str: 'error',
                completed: false,
                messages: [['execution_error', { node_id: nodeId, exception_message: errMsg }]],
              },
            });
            this.runningEntry = null;
            this.broadcastJson({
              type: 'executing',
              data: { node: null, prompt_id: entry.promptId },
            });
            this.broadcastStatus();
            this.pumpQueue();
            return;
          }

          this.broadcastJson({
            type: 'progress',
            data: { value: step, max: steps, prompt_id: entry.promptId, node: nodeId },
          });

          const previewPng = encodeDeterministicPng({
            width: 96,
            height: 54,
            step,
            totalSteps: steps,
            seed: activeSeed,
            arch,
          });
          this.broadcastBinaryPreview(previewPng);

          const pct = Math.round((step / steps) * 100);
          const rate = arch === 'krea2' ? '1.89s/it' : '1.42s/it';
          this.onStdoutLine?.(`${String(pct).padStart(3, ' ')}%|██████████| ${step}/${steps} [00:12<00:08, ${rate}]`);

          if (this.silentDeadlockFault && step === this.silentDeadlockFault.afterStep) {
            this.enterSilentDeadlock(
              nodeId,
              `Injected ROCm HIP silent deadlock frozen after step ${step}/${steps}`,
            );
            return;
          }
        }
      } else if (node.class_type === 'SaveImage' || node.class_type === 'PreviewImage') {
        const prefix = String(node.inputs.filename_prefix ?? 'ComfyScratch').replace(/[^a-zA-Z0-9_-]/g, '_');
        const filename = `${prefix}_${String(entry.number).padStart(5, '0')}_${activeSeed}.png`;
        const finalPng = encodeDeterministicPng({
          width: 128,
          height: 72,
          step: 12,
          totalSteps: 12,
          seed: activeSeed,
          arch,
          textChunks: {
            prompt: JSON.stringify(entry.prompt),
          },
        });
        await writeFile(path.join(this.outputDir, filename), finalPng);
        const images: HistoryImageEntry[] = [{ filename, subfolder: '', type: 'output' }];
        outputs[nodeId] = { images };
        this.broadcastJson({
          type: 'executed',
          data: {
            node: nodeId,
            output: { images },
            prompt_id: entry.promptId,
          },
        });
      }
    }

    if (this.runGeneration !== generation || this.deadlocked) return;

    this.history.set(entry.promptId, {
      prompt: [entry.number, entry.promptId, entry.prompt, entry.extraData, orderedNodeIds],
      outputs,
      status: {
        status_str: 'success',
        completed: true,
        messages: [['execution_success', { prompt_id: entry.promptId }]],
      },
    });

    this.runningEntry = null;
    this.broadcastJson({
      type: 'executing',
      data: { node: null, prompt_id: entry.promptId },
    });
    this.broadcastJson({
      type: 'execution_success',
      data: { prompt_id: entry.promptId, timestamp: Date.now() },
    });
    this.broadcastStatus();
    this.pumpQueue();
  }

  private finishInterrupted(entry: QueuedPromptEntry): void {
    this.interruptRequested = false;
    this.broadcastJson({
      type: 'execution_interrupted',
      data: { prompt_id: entry.promptId },
    });
    this.runningEntry = null;
    this.broadcastJson({
      type: 'executing',
      data: { node: null, prompt_id: entry.promptId },
    });
    this.broadcastStatus();
    this.pumpQueue();
  }
}
