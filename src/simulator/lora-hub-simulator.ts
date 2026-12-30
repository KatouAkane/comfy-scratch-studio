import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LoraSourceEndpoints } from '../host/lora-hub.js';
import type { LoraSourceId, ModelArch } from '../shared/types.js';
import { encodeDeterministicPng } from './png-generator.js';

/**
 * Generates a real, specification-compliant `.safetensors` binary buffer
 * (8-byte LE uint64 header length + UTF-8 JSON tensor header + raw float16 tensor payload).
 */
export function createValidSafetensorsBuffer(options?: {
  readonly metadata?: Readonly<Record<string, string>>;
  readonly tensorByteLength?: number;
}): { readonly buffer: Buffer; readonly sha256: string } {
  const payloadBytes = Math.max(16, Math.ceil((options?.tensorByteLength ?? 256) / 8) * 8);
  const headerObj: Record<string, unknown> = {
    __metadata__: {
      format: 'pt',
      generator: 'dsh-plugin-comfy-scratch-simulator',
      ...(options?.metadata ?? {}),
    },
    'lora_unet_down_blocks_0.lora_down.weight': {
      dtype: 'F16',
      shape: [4, payloadBytes / 8],
      data_offsets: [0, payloadBytes],
    },
  };
  const headerJson = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenPrefix = Buffer.alloc(8);
  lenPrefix.writeBigUInt64LE(BigInt(headerJson.length), 0);
  const tensorPayload = Buffer.alloc(payloadBytes, 0x3c);
  const buffer = Buffer.concat([lenPrefix, headerJson, tensorPayload]);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { buffer, sha256 };
}

export interface SimulatedLoraItem {
  readonly id: string;
  readonly source: LoraSourceId;
  readonly title: string;
  readonly author: string;
  readonly arch: ModelArch;
  readonly baseModel: string;
  readonly filename: string;
  readonly triggerWords: readonly string[];
  readonly descriptionZh: string;
  readonly reportedSizeBytes: number;
  readonly seed: number;
  readonly payloadKind?: 'valid_safetensors' | 'pickle_ckpt' | 'html_disguised' | 'tampered_sha256';
}

export interface LoraHubSimulatorOptions {
  readonly overseasBlocked?: boolean;
  readonly isOverseasBlocked?: () => boolean;
  readonly overseasTimeoutDelayMs?: number;
  readonly domesticDelayMs?: number;
  readonly items?: readonly SimulatedLoraItem[];
}

export const DEFAULT_SIMULATED_LORA_ITEMS: readonly SimulatedLoraItem[] = [
  ...['chinatsu', 'firefly', 'frieren'].map((name, index): SimulatedLoraItem => ({
    id: 'ms-' + name, source: 'modelscope', title: name + ' · Character LoRA',
    author: 'TwinStudio', arch: 'illustrious', baseModel: 'Illustrious XL',
    filename: name + '_character.safetensors', triggerWords: [name],
    descriptionZh: '角色造型仿真卡片', reportedSizeBytes: 64 * 1024 * 1024, seed: 40 + index,
  })),
  {
    id: 'ms-kodak-vision3-500t',
    source: 'modelscope',
    title: 'Kodak Vision3 500T · 电影胶片体积光影',
    author: 'CineLabCN',
    arch: 'krea2',
    baseModel: 'Krea 2 Turbo',
    filename: 'krea2_kodak_vision3_500t.safetensors',
    triggerWords: ['kodak_500t', 'cinematic volumetric rimlight', '35mm halation'],
    descriptionZh: '国内魔搭社区直连高速下载，强化 35mm 电影胶片颗粒与暗部青橙层次。',
    reportedSizeBytes: 151_204_864,
    seed: 1024,
  },
  {
    id: 'liblib-delicate-brush-anime',
    source: 'liblib',
    title: '细腻厚涂水彩笔触 · 二次元光影壁纸',
    author: 'NekoAtelier',
    arch: 'illustrious',
    baseModel: 'Illustrious XL',
    filename: 'illustrious_delicate_brush_watercolor.safetensors',
    triggerWords: ['delicate painterly', 'luminous hair strands', 'soft watercolor edge'],
    descriptionZh: 'LiblibAI 国内直连精选，专为 Illustrious (SDXL) 优化的通透笔触与星光瞳孔。',
    reportedSizeBytes: 228_589_568,
    seed: 2048,
  },
  {
    id: 'ms-cyber-neon-rain',
    source: 'modelscope',
    title: '雨夜霓虹漫反射 · Krea 2 实拍人像',
    author: 'LensCraft',
    arch: 'krea2',
    baseModel: 'Krea 2 Turbo',
    filename: 'krea2_neon_rain_portrait.safetensors',
    triggerWords: ['wet asphalt reflection', 'anamorphic bokeh', 'neon rim light'],
    descriptionZh: '针对 Krea 2 Turbo cfg=1.0 蒸馏权重微调，12 步即可稳定还原真实皮肤与雨夜反光。',
    reportedSizeBytes: 138_412_032,
    seed: 3072,
  },
  {
    id: 'civitai-anamorphic-cinema',
    source: 'civitai',
    title: 'Anamorphic 2.39:1 Film Grain & Flare',
    author: 'OpticForge',
    arch: 'krea2',
    baseModel: 'Krea 2 Turbo',
    filename: 'krea2_anamorphic_flare_v2.safetensors',
    triggerWords: ['anamorphic lens flare', 'kodak film grain'],
    descriptionZh: 'Civitai 海外源电影变形宽银幕镜头光斑微调权重。',
    reportedSizeBytes: 164_626_432,
    seed: 4096,
  },
  {
    id: 'hf-illustrious-ink-wash',
    source: 'huggingface',
    title: '东方水墨宣纸质感 · Illustrious LoRA',
    author: 'InkStudioHF',
    arch: 'illustrious',
    baseModel: 'Illustrious XL',
    filename: 'illustrious_oriental_ink_wash.safetensors',
    triggerWords: ['ink wash painting', 'xuan paper texture', 'flowing brushwork'],
    descriptionZh: 'HuggingFace 开源国风水墨笔触 LoRA，兼容 Illustrious Danbooru 标签体系。',
    reportedSizeBytes: 192_937_984,
    seed: 5120,
  },
  {
    id: 'liblib-legacy-sd15-incompatible',
    source: 'liblib',
    title: '复古胶片人像 (旧版 SD 1.5 不兼容示例)',
    author: 'LegacyArchive',
    arch: 'universal',
    baseModel: 'SD 1.5',
    filename: 'legacy_sd15_film_portrait.safetensors',
    triggerWords: ['vintage_sd15'],
    descriptionZh: '用于验证架构隔离护栏：该权重属于 SD 1.5 底座，不可混入 Krea 2 / Illustrious。',
    reportedSizeBytes: 75_497_472,
    seed: 6144,
  },
];

/**
 * Physically isolated loopback HTTP twin of ModelScope / LiblibAI / Civitai / HuggingFace
 * inside `src/simulator/` for deterministic unit tests and browser visual QA without external network flakiness.
 */
export class LoraHubSimulator {
  private readonly items: readonly SimulatedLoraItem[];
  private readonly domesticDelayMs: number;
  private readonly isOverseasBlockedFn?: () => boolean;
  private overseasBlocked: boolean;
  private overseasTimeoutDelayMs: number;

  private server: http.Server | null = null;
  private port = 0;
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly fileAssets = new Map<string, { readonly buffer: Buffer; readonly sha256: string }>();
  private readonly coverAssets = new Map<string, Buffer>();

  constructor(options: LoraHubSimulatorOptions = {}) {
    this.items = options.items ?? DEFAULT_SIMULATED_LORA_ITEMS;
    if (options.isOverseasBlocked) {
      this.isOverseasBlockedFn = options.isOverseasBlocked;
    }
    this.overseasBlocked = options.overseasBlocked ?? true;
    this.overseasTimeoutDelayMs = options.overseasTimeoutDelayMs ?? 1_900;
    this.domesticDelayMs = options.domesticDelayMs ?? 8;

    for (const item of this.items) {
      if (item.payloadKind === 'pickle_ckpt') {
        const buf = Buffer.from([0x80, 0x04, 0x95, 0x10, 0x00, 0x00, 0x00, 0x00, 0x7d, 0x94, 0x2e]);
        this.fileAssets.set(item.filename, {
          buffer: buf,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      } else if (item.payloadKind === 'html_disguised') {
        const buf = Buffer.from('<!DOCTYPE html><html><body>Login Required</body></html>', 'utf8');
        this.fileAssets.set(item.filename, {
          buffer: buf,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      } else {
        const created = createValidSafetensorsBuffer({
          metadata: {
            title: item.title,
            base_model: item.baseModel,
            source: item.source,
          },
          tensorByteLength: 512,
        });
        this.fileAssets.set(item.filename, created);
      }

      const coverPng = encodeDeterministicPng({
        width: 150,
        height: 200, // crisp 3:4 portrait aspect ratio matching DESIGN_TOKENS.md §5.2
        step: 12,
        totalSteps: 12,
        seed: item.seed,
        arch: item.arch === 'illustrious' ? 'illustrious' : 'krea2',
      });
      this.coverAssets.set(item.id, coverPng);
    }
  }

  setOverseasBlocked(blocked: boolean, timeoutDelayMs?: number): void {
    this.overseasBlocked = blocked;
    if (timeoutDelayMs !== undefined) {
      this.overseasTimeoutDelayMs = timeoutDelayMs;
    }
  }

  get baseUrl(): string {
    if (!this.server || this.port === 0) {
      throw new Error('LoraHubSimulator is not running');
    }
    return `http://127.0.0.1:${this.port}`;
  }

  getEndpoints(): LoraSourceEndpoints {
    const base = this.baseUrl;
    return {
      modelscopeProbeUrl: `${base}/modelscope/probe`,
      modelscopeSearchUrl: `${base}/modelscope/search`,
      liblibProbeUrl: `${base}/liblib/probe`,
      liblibSearchUrl: `${base}/liblib/search`,
      civitaiProbeUrl: `${base}/civitai/probe`,
      civitaiSearchUrl: `${base}/civitai/v1/models`,
      huggingfaceProbeUrl: `${base}/huggingface/probe`,
      huggingfaceSearchUrl: `${base}/huggingface/api/models`,
    };
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl;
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
    const addr = server.address() as AddressInfo;
    this.server = server;
    this.port = addr.port;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private filterItems(source: LoraSourceId, query: string): SimulatedLoraItem[] {
    const needle = query.trim().toLowerCase();
    if (needle === 'style') return this.items.filter(item =>
      item.source === source && !item.filename.includes('_character'));
    const rawTokens = needle
      .split(/[\s,，、·/|]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const STOP_TOKENS = new Set(['lora', 'loras', 'model', 'models', 'safetensors']);
    const meaningfulTokens = rawTokens.filter((t) => !STOP_TOKENS.has(t));

    if (
      !needle ||
      meaningfulTokens.length === 0 ||
      (meaningfulTokens.length === 1 &&
        (meaningfulTokens[0] === 'krea2' || meaningfulTokens[0] === 'illustrious'))
    ) {
      const archOnly = meaningfulTokens[0] ?? needle;
      return this.items.filter((item) => {
        if (item.source !== source) return false;
        if (archOnly === 'krea2') return item.arch === 'krea2' || item.arch === 'universal';
        if (archOnly === 'illustrious') return item.arch === 'illustrious' || item.arch === 'universal';
        return true;
      });
    }

    // Expand CJK runs >= 3 chars with 2-char CJK sub-grams (e.g. "电影感" -> ["电影感", "电影", "影感"])
    const expandedTokenGroups = meaningfulTokens.map((tok) => {
      const variants = new Set<string>([tok]);
      if (/^[\u4e00-\u9fff]{3,}$/.test(tok)) {
        for (let i = 0; i <= tok.length - 2; i += 1) {
          variants.add(tok.slice(i, i + 2));
        }
      }
      return [...variants];
    });

    const scored: Array<{ item: SimulatedLoraItem; score: number }> = [];
    for (const item of this.items) {
      if (item.source !== source) continue;
      const haystack = [
        item.title,
        item.filename,
        item.baseModel,
        item.author,
        item.descriptionZh,
        ...item.triggerWords,
      ]
        .join(' ')
        .toLowerCase();

      if (haystack.includes(needle)) {
        scored.push({ item, score: expandedTokenGroups.length + 2 });
        continue;
      }

      let matchedGroups = 0;
      for (const group of expandedTokenGroups) {
        if (group.some((variant) => haystack.includes(variant))) {
          matchedGroups += 1;
        }
      }
      if (matchedGroups > 0) {
        scored.push({ item, score: matchedGroups });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map((entry) => entry.item);
  }

  private async delay(ms: number, req?: IncomingMessage): Promise<boolean> {
    if (ms <= 0) return true;
    return await new Promise<boolean>((resolve) => {
      let finished = false;
      const done = (completed: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.activeTimers.delete(timer);
        req?.off('close', onClose);
        resolve(completed);
      };
      const onClose = () => done(false);
      const timer = setTimeout(() => done(true), ms);
      timer.unref?.();
      this.activeTimers.add(timer);
      req?.once('close', onClose);
    });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(body));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    // Overseas connectivity simulation (timeouts beyond 1500ms when blocked!)
    if (pathname.startsWith('/civitai/') || pathname.startsWith('/huggingface/')) {
      const blocked = this.isOverseasBlockedFn ? this.isOverseasBlockedFn() : this.overseasBlocked;
      if (blocked) {
        const completed = await this.delay(this.overseasTimeoutDelayMs, req);
        if (completed && !res.writableEnded) {
          res.statusCode = 504;
          res.end('Simulated overseas network timeout');
        }
        return;
      }
    }

    if (
      pathname === '/modelscope/probe' ||
      pathname === '/liblib/probe' ||
      pathname === '/civitai/probe' ||
      pathname === '/huggingface/probe'
    ) {
      await this.delay(this.domesticDelayMs);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end('{"ok":true}');
      }
      return;
    }

    if (pathname === '/modelscope/search' || pathname === '/liblib/search') {
      await this.delay(this.domesticDelayMs);
      const source: LoraSourceId = pathname.startsWith('/modelscope/') ? 'modelscope' : 'liblib';
      const q = u.searchParams.get('Name') ?? u.searchParams.get('keyword') ?? '';
      const matched = this.filterItems(source, q);
      const base = this.baseUrl;
      this.sendJson(res, 200, {
        items: matched.map((item) => {
          const asset = this.fileAssets.get(item.filename);
          const reportedSha =
            item.payloadKind === 'tampered_sha256'
              ? '0'.repeat(64)
              : asset?.sha256;
          return {
            id: item.id,
            title: item.title,
            author: item.author,
            baseModel: item.baseModel,
            filename: item.filename,
            triggerWords: item.triggerWords,
            descriptionZh: item.descriptionZh,
            sizeBytes: item.reportedSizeBytes,
            coverUrl: `${base}/covers/${encodeURIComponent(item.id)}.png`,
            downloadUrl: `${base}/files/${encodeURIComponent(item.filename)}`,
            sha256: reportedSha,
            homepageUrl: `${base}/model/${encodeURIComponent(item.id)}`,
          };
        }),
      });
      return;
    }

    if (pathname === '/civitai/v1/models') {
      await this.delay(this.domesticDelayMs);
      const q = u.searchParams.get('query') ?? '';
      const matched = this.filterItems('civitai', q);
      const base = this.baseUrl;
      this.sendJson(res, 200, {
        items: matched.map((item) => {
          const asset = this.fileAssets.get(item.filename);
          return {
            id: item.id,
            name: item.title,
            creator: { username: item.author },
            modelVersions: [
              {
                baseModel: item.baseModel,
                trainedWords: item.triggerWords,
                images: [{ url: `${base}/covers/${encodeURIComponent(item.id)}.png` }],
                files: [
                  {
                    name: item.filename,
                    sizeKB: Math.round(item.reportedSizeBytes / 1024),
                    downloadUrl: `${base}/files/${encodeURIComponent(item.filename)}`,
                    hashes: {
                      SHA256:
                        item.payloadKind === 'tampered_sha256'
                          ? 'f'.repeat(64)
                          : asset?.sha256,
                    },
                  },
                ],
              },
            ],
          };
        }),
      });
      return;
    }

    if (pathname === '/huggingface/api/models') {
      await this.delay(this.domesticDelayMs);
      const q = u.searchParams.get('search') ?? '';
      const matched = this.filterItems('huggingface', q);
      const base = this.baseUrl;
      this.sendJson(
        res,
        200,
        matched.map((item) => {
          const asset = this.fileAssets.get(item.filename);
          return {
            id: `${item.author}/${item.id}`,
            title: item.title,
            author: item.author,
            coverUrl: `${base}/covers/${encodeURIComponent(item.id)}.png`,
            cardData: {
              base_model: item.baseModel,
              trigger_words: item.triggerWords,
            },
            siblings: [
              {
                rfilename: item.filename,
                size: item.reportedSizeBytes,
                downloadUrl: `${base}/files/${encodeURIComponent(item.filename)}`,
                lfs: {
                  size: item.reportedSizeBytes,
                  sha256:
                    item.payloadKind === 'tampered_sha256'
                      ? 'a'.repeat(64)
                      : asset?.sha256,
                },
              },
            ],
          };
        }),
      );
      return;
    }

    if (pathname.startsWith('/covers/') && pathname.endsWith('.png')) {
      const id = decodeURIComponent(pathname.slice('/covers/'.length, -'.png'.length));
      const png = this.coverAssets.get(id);
      if (!png) {
        res.statusCode = 404;
        res.end('Cover not found');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', String(png.length));
      res.end(png);
      return;
    }

    if (pathname.startsWith('/files/')) {
      const fname = decodeURIComponent(pathname.slice('/files/'.length));
      const asset = this.fileAssets.get(fname);
      if (!asset) {
        res.statusCode = 404;
        res.end('File not found');
        return;
      }
      const item = this.items.find((i) => i.filename === fname);
      res.statusCode = 200;
      res.setHeader(
        'content-type',
        item?.payloadKind === 'html_disguised' ? 'text/html; charset=utf-8' : 'application/octet-stream',
      );
      res.setHeader('content-disposition', `attachment; filename="${fname}"`);
      res.setHeader('content-length', String(asset.buffer.length));
      res.end(asset.buffer);
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  }
}
