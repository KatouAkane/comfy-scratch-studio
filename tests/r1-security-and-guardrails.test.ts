import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { deflateSync } from 'node:zlib';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../src/compiler/index.js';
import {
  apply as applyHostPlugin,
  assertOutboundUrlAllowed,
  createHostSettingsReader,
  isAllowedWriteSecFetchSite,
  isPrivateOrRestrictedIp,
  LoraHub,
  LoraHubError,
  isPathInsideRoot,
  measureWorkspaceInpaintMasks,
  OutboundAddressBlockedError,
  PathBoundaryViolationError,
  performSafeHttpRequest,
  ProcessManager,
  QueueScheduler,
  readFileWithinRealRoot,
  readSafeStreamToBuffer,
  SilentDeadlockWatchdog,
  sniffSafeRasterImage,
  TrainerHub,
  TrainerHubError,
  ComfyClient,
  validateUploadedInputImageReceipt,
  type ComfyWsMessageEvent,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
} from '../src/host/index.js';
import { BLOCK_CATALOG, type ComfyPromptGraph, type ScratchWorkspaceAst } from '../src/shared/index.js';
import {
  createValidSafetensorsBuffer,
  encodeDeterministicPng,
  LoraHubSimulator,
  TrainerCloudSimulator,
} from '../src/simulator/index.js';

const cleanupTasks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    if (fn) await fn();
  }
});

/** Encodes an RGBA PNG where `maskedFraction` of pixels have alpha = 0 (ComfyUI masked = 1 - alpha/255). */
function encodeTestRgbaMaskPng(width: number, height: number, maskedFraction: number): Buffer {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };

  const totalPixels = width * height;
  const maskedPixels = Math.round(totalPixels * Math.max(0, Math.min(1, maskedFraction)));
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  let idx = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0; // None filter
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = 255;
      raw[p + 1] = 255;
      raw[p + 2] = 255;
      raw[p + 3] = idx < maskedPixels ? 0 : 255; // alpha=0 => ComfyUI mask=1.0
      idx += 1;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function startTempHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly baseUrl: string; readonly port: number; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanupTasks.push(close);
  return { baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port, close };
}

class MockHttpRequest extends EventEmitter {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  private readonly bodyChunks: Buffer[];

  constructor(method: string, url: string, headers: IncomingHttpHeaders, body?: unknown) {
    super();
    this.method = method;
    this.url = url;
    this.headers = headers;
    this.bodyChunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    for (const chunk of this.bodyChunks) {
      yield chunk;
    }
  }
}

class MockHttpResponse extends EventEmitter {
  statusCode = 200;
  readonly headers = new Map<string, string>();
  readonly chunks: Buffer[] = [];
  writableEnded = false;

  setHeader(name: string, value: string | number | readonly string[]): void {
    this.headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
  }

  getHeader(name: string): string | undefined {
    return this.headers.get(name.toLowerCase());
  }

  write(chunk: string | Buffer): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }

  json<T = Record<string, unknown>>(): T {
    return JSON.parse(this.buffer().toString('utf8')) as T;
  }
}

function createMockHostHarness(options?: {
  readonly config?: HostPluginRawConfig;
  readonly runtimeDeps?: HostRuntimeDeps;
}) {
  let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | null = null;
  const disposers: Array<() => void> = [];

  const mockCtx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => 'http://127.0.0.1:4690',
      register(entry: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        registeredHandler = entry.handler;
        return () => {
          registeredHandler = null;
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        return headers['x-test-auth'] === 'valid' ? undefined : 401;
      },
    },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn: () => void | (() => void)) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
  } as unknown as Context;

  applyHostPlugin(mockCtx, options?.config, options?.runtimeDeps);

  const request = async (
    method: string,
    url: string,
    body?: unknown,
    headers?: IncomingHttpHeaders,
  ) => {
    if (!registeredHandler) throw new Error('Route not registered');
    const req = new MockHttpRequest(
      method,
      url,
      headers ?? {
        'x-test-auth': 'valid',
        ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
      },
      body,
    );
    const res = new MockHttpResponse();
    await registeredHandler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return res;
  };

  const dispose = () => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  };
  cleanupTasks.push(dispose);

  return { request, dispose };
}

describe('R1 Security & Guardrails Regression Suite (R1-01..R1-07)', () => {
  it('R1-01: binds cloudTrainerApiKey strictly to trusted origin whitelist and strips Authorization from third-party object storage & untrusted customWorkerUrl', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-01-'));
    cleanupTasks.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const validArtifact = createValidSafetensorsBuffer({ tensorByteLength: 256 });
    const workerAuthHeaders: Array<string | undefined> = [];
    const storageAuthHeaders: Array<string | undefined> = [];
    const untrustedCustomAuthHeaders: Array<string | undefined> = [];

    // Origin B: independent third-party object storage serving presigned artifact URL
    const storageServer = await startTempHttpServer((req, res) => {
      storageAuthHeaders.push(req.headers.authorization);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(validArtifact.buffer.length));
      res.end(validArtifact.buffer);
    });

    // Origin A: trusted cloud worker gateway that returns Origin B's presigned artifact URL
    const workerServer = await startTempHttpServer(async (req, res) => {
      workerAuthHeaders.push(req.headers.authorization);
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_r101', datasetPath: 'remote_datasets/ds_r101' }));
        return;
      }
      if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_r101/files/')) {
        for await (const _chunk of req) {
          // drain
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_r101/finalize') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_r101', datasetPath: 'remote_datasets/ds_r101' }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, remoteJobId: 'job_r101', status: 'running' }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/job_r101') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            remoteJobId: 'job_r101',
            status: 'completed',
            progressStep: 1200,
            totalSteps: 1200,
            artifact: {
              filename: 'krea2_r101.safetensors',
              downloadUrl: `${storageServer.baseUrl}/presigned/krea2_r101.safetensors?sig=abc`,
              sha256: validArtifact.sha256,
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // Origin C: untrusted customWorkerUrl supplied by session config
    const customWorkerServer = await startTempHttpServer((req, res) => {
      untrustedCustomAuthHeaders.push(req.headers.authorization);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      const png = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 1, arch: 'krea2' });
      res.end(
        JSON.stringify({
          ok: true,
          items: [{ filename: 'c1.png', width: 512, height: 512, caption: 'test', pngBase64: png.toString('base64') }],
        }),
      );
    });

    const hub = new TrainerHub({
      settings: {
        comfySharedDir: tmpRoot,
        cloudTrainerApiKey: 'super-secret-trainer-key-r101',
      },
      cloudWorkerBaseUrl: workerServer.baseUrl,
      // Explicitly allow outbound connections to Origin B & C for test, while ONLY Origin A is trusted for credentials!
      allowedOutboundOrigins: [storageServer.baseUrl, customWorkerServer.baseUrl],
      pollIntervalMs: 25,
    });
    cleanupTasks.push(() => hub.dispose());

    const draft = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'r101_style' });
    const samplePng = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 9, arch: 'krea2' });
    await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_drop',
      files: [{ filename: 'a.png', base64: samplePng.toString('base64') }],
    });
    const confirmed = await hub.confirmDatasetGrid(draft.sessionId);
    await hub.approveAndStartTraining({
      sessionId: draft.sessionId,
      ticketId: confirmed.ticket.ticketId,
      confirmationToken: confirmed.ticket.confirmationToken!,
      userApproved: true,
    });

    const settled = await hub.waitForSessionSettlement(draft.sessionId, 5_000);
    expect(settled.status).toBe('completed');
    expect(workerAuthHeaders.length).toBeGreaterThanOrEqual(3);
    expect(workerAuthHeaders.every((h) => h === 'Bearer super-secret-trainer-key-r101')).toBe(true);
    // Third-party object storage MUST NOT receive Authorization!
    expect(storageAuthHeaders).toEqual([undefined]);

    // Session customWorkerUrl NOT in trusted whitelist MUST NOT receive cloudTrainerApiKey on collect!
    const customDraft = hub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 'custom_probe',
      cloudProviderId: 'custom_worker',
      customWorkerUrl: customWorkerServer.baseUrl,
    });
    await hub.importDatasetImages({
      sessionId: customDraft.sessionId,
      mode: 'ai_web_ref',
      count: 1,
    });
    expect(untrustedCustomAuthHeaders).toEqual([undefined]);
  });

  it('R1-02: selects Civitai/HuggingFace credentials strictly by hop destination origin (direct CDN & 302 redirect never receive Authorization)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-02-'));
    cleanupTasks.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const validLora = createValidSafetensorsBuffer({ tensorByteLength: 256 });
    const cdnAuthHeaders: Array<string | undefined> = [];
    const civitaiAuthHeaders: Array<string | undefined> = [];
    const hfAuthHeaders: Array<string | undefined> = [];

    // Third-party CDN origin (untrusted for Civitai/HF tokens)
    const cdnServer = await startTempHttpServer((req, res) => {
      cdnAuthHeaders.push(req.headers.authorization);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(validLora.buffer.length));
      res.end(validLora.buffer);
    });

    // Mock Civitai source origin: candidate 1 points directly to CDN (hop 0); candidate 2 redirects 302 to CDN
    const civitaiOrigin = await startTempHttpServer((req, res) => {
      civitaiAuthHeaders.push(req.headers.authorization);
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'civ-cdn-hop0',
                name: 'Direct CDN LoRA',
                creator: { username: 'tester' },
                modelVersions: [
                  {
                    baseModel: 'Krea 2 Turbo',
                    trainedWords: ['direct_cdn'],
                    files: [
                      {
                        name: 'direct_cdn.safetensors',
                        sizeKB: 1,
                        downloadUrl: `${cdnServer.baseUrl}/files/direct_cdn.safetensors`,
                        hashes: { SHA256: validLora.sha256 },
                      },
                    ],
                  },
                ],
              },
              {
                id: 'civ-redirect',
                name: 'Redirect CDN LoRA',
                creator: { username: 'tester' },
                modelVersions: [
                  {
                    baseModel: 'Krea 2 Turbo',
                    trainedWords: ['redir_cdn'],
                    files: [
                      {
                        name: 'redir_cdn.safetensors',
                        sizeKB: 1,
                        downloadUrl: `${civitaiOrigin.baseUrl}/dl-redirect/redir_cdn.safetensors`,
                        hashes: { SHA256: validLora.sha256 },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/dl-redirect/redir_cdn.safetensors') {
        res.statusCode = 302;
        res.setHeader('location', `${cdnServer.baseUrl}/files/redir_cdn.safetensors`);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // Mock HuggingFace source origin pointing directly to CDN on hop 0
    const hfOrigin = await startTempHttpServer((req, res) => {
      hfAuthHeaders.push(req.headers.authorization);
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify([
            {
              id: 'org/hf-cdn',
              title: 'HF CDN LoRA',
              cardData: { base_model: 'Krea 2 Turbo', trigger_words: ['hf_cdn'] },
              siblings: [
                {
                  rfilename: 'hf_cdn.safetensors',
                  size: validLora.buffer.length,
                  downloadUrl: `${cdnServer.baseUrl}/files/hf_cdn.safetensors`,
                  lfs: { size: validLora.buffer.length, sha256: validLora.sha256 },
                },
              ],
            },
          ]),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const domesticSim = new LoraHubSimulator();
    await domesticSim.start();
    cleanupTasks.push(() => domesticSim.stop());
    const domEp = domesticSim.getEndpoints();

    const hub = new LoraHub({
      settings: {
        comfySharedDir: tmpRoot,
        proxyUrl: '',
        civitaiApiKey: 'civitai-secret-r102',
        hfToken: 'hf-secret-r102',
      },
      endpoints: {
        modelscopeProbeUrl: domEp.modelscopeProbeUrl,
        modelscopeSearchUrl: domEp.modelscopeSearchUrl,
        liblibProbeUrl: domEp.liblibProbeUrl,
        liblibSearchUrl: domEp.liblibSearchUrl,
        civitaiProbeUrl: `${civitaiOrigin.baseUrl}/probe`,
        civitaiSearchUrl: `${civitaiOrigin.baseUrl}/search`,
        huggingfaceProbeUrl: `${hfOrigin.baseUrl}/probe`,
        huggingfaceSearchUrl: `${hfOrigin.baseUrl}/search`,
      },
      allowedOutboundOrigins: [cdnServer.baseUrl],
    });

    const searched = await hub.search({ query: 'LoRA', arch: 'krea2', domesticOnly: false });
    const directCdnCand = searched.candidates.find((c) => c.filename === 'direct_cdn.safetensors')!;
    const redirCdnCand = searched.candidates.find((c) => c.filename === 'redir_cdn.safetensors')!;
    const hfCdnCand = searched.candidates.find((c) => c.filename === 'hf_cdn.safetensors')!;
    expect(directCdnCand).toBeDefined();
    expect(redirCdnCand).toBeDefined();
    expect(hfCdnCand).toBeDefined();

    await hub.downloadConfirmedCandidate({
      candidateId: directCdnCand.candidateId,
      confirmationToken: directCdnCand.confirmationToken!,
      userConfirmed: true,
    });
    await hub.downloadConfirmedCandidate({
      candidateId: redirCdnCand.candidateId,
      confirmationToken: redirCdnCand.confirmationToken!,
      userConfirmed: true,
    });
    await hub.downloadConfirmedCandidate({
      candidateId: hfCdnCand.candidateId,
      confirmationToken: hfCdnCand.confirmationToken!,
      userConfirmed: true,
    });

    // Source origins received their own credentials
    expect(civitaiAuthHeaders.every((h) => h === 'Bearer civitai-secret-r102')).toBe(true);
    expect(hfAuthHeaders.every((h) => h === 'Bearer hf-secret-r102')).toBe(true);
    // Third-party CDN received ZERO Authorization headers across all 3 downloads (direct hop-0 & 302 redirect)!
    expect(cdnAuthHeaders).toEqual([undefined, undefined, undefined]);
  });

  it('R1-03: blocks loopback, RFC1918, metadata, IPv6, and ::ffff:127.0.0.1 across direct, CONNECT proxy, and 3xx redirects with zero socket connections', async () => {
    // 1. Direct IP / IPv6-mapped / metadata classifier checks
    for (const restricted of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::127.0.0.1',
    ]) {
      expect(isPrivateOrRestrictedIp(restricted), `expected ${restricted} to be blocked`).toBe(true);
    }
    expect(isPrivateOrRestrictedIp('93.184.216.34')).toBe(false);
    expect(isPrivateOrRestrictedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    // 2. Mock DNS resolver returning restricted IPs -> assert ZERO fetch calls made!
    let directFetchAttempts = 0;
    const mockFetch: typeof fetch = async () => {
      directFetchAttempts += 1;
      return new Response('should-never-connect', { status: 200 });
    };

    const dnsTable: Record<string, readonly string[]> = {
      'rebind-loopback.test': ['127.0.0.1'],
      'rebind-v6mapped.test': ['::ffff:127.0.0.1'],
      'rebind-metadata.test': ['169.254.169.254'],
      'rebind-ula.test': ['fd00::1'],
      'public-redirector.test': ['93.184.216.34'],
    };
    const mockDns = async (host: string) => {
      const ips = dnsTable[host];
      if (!ips) throw new Error(`NXDOMAIN ${host}`);
      return ips;
    };

    for (const url of [
      'http://127.0.0.1:8188/system_stats',
      'http://[::1]:8188/system_stats',
      'http://[::ffff:127.0.0.1]:8188/system_stats',
      'http://169.254.169.254/latest/meta-data/',
      'https://rebind-loopback.test/cover.png',
      'https://rebind-v6mapped.test/cover.png',
      'https://rebind-metadata.test/cover.png',
      'https://rebind-ula.test/cover.png',
    ]) {
      await expect(
        performSafeHttpRequest({
          url,
          timeoutMs: 1_000,
          fetchImpl: mockFetch,
          policy: { dnsLookup: mockDns },
        }),
      ).rejects.toBeInstanceOf(OutboundAddressBlockedError);
    }
    expect(directFetchAttempts).toBe(0);

    // 3. HTTP CONNECT proxy tunnel MUST NOT receive a CONNECT request when target resolves to restricted IP!
    let connectRequestsReceived = 0;
    const proxyServer = http.createServer((_req, res) => {
      connectRequestsReceived += 1;
      res.statusCode = 500;
      res.end();
    });
    proxyServer.on('connect', (_req, socket) => {
      connectRequestsReceived += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    cleanupTasks.push(() => new Promise<void>((r) => proxyServer.close(() => r())));
    const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;

    await expect(
      performSafeHttpRequest({
        url: 'https://rebind-metadata.test/secret',
        proxyUrl,
        timeoutMs: 1_000,
        policy: { dnsLookup: mockDns },
      }),
    ).rejects.toBeInstanceOf(OutboundAddressBlockedError);
    expect(connectRequestsReceived).toBe(0);

    // 4. 3xx redirect from allowed public host to restricted IPv6-mapped loopback MUST be blocked before hop 1!
    const visitedUrls: string[] = [];
    const redirectFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      visitedUrls.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: 'http://[::ffff:127.0.0.1]:8188/internal' },
      });
    };
    await expect(
      performSafeHttpRequest({
        url: 'https://public-redirector.test/start',
        timeoutMs: 1_000,
        fetchImpl: redirectFetch,
        policy: { dnsLookup: mockDns },
      }),
    ).rejects.toBeInstanceOf(OutboundAddressBlockedError);
    expect(visitedUrls).toEqual(['https://public-redirector.test/start']);

    // 5. TrainerHub customWorkerUrl pointing to loopback/metadata is blocked with 403 OUTBOUND_BLOCKED
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'r1-03-tr-'));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));
    const trainerHub = new TrainerHub({
      settings: { comfySharedDir: tmpDir, cloudTrainerApiKey: 'k' },
      dnsLookup: mockDns,
    });
    cleanupTasks.push(() => trainerHub.dispose());
    const sess = trainerHub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 'ssrf',
      cloudProviderId: 'custom_worker',
      customWorkerUrl: 'http://169.254.169.254/latest',
    });
    await expect(
      trainerHub.importDatasetImages({ sessionId: sess.sessionId, mode: 'ai_web_ref', count: 1 }),
    ).rejects.toMatchObject({ code: 'OUTBOUND_BLOCKED', status: 403 } satisfies Partial<TrainerHubError>);

    // 6. Explicit allowedOrigins exemption returns validated ResolvedOutboundTarget (URL + bound IP)
    const allowed = await assertOutboundUrlAllowed('http://127.0.0.1:54321/api', {
      allowedOrigins: new Set(['http://127.0.0.1:54321']),
    });
    expect(allowed.url.origin).toBe('http://127.0.0.1:54321');
    expect(allowed.address).toBe('127.0.0.1');
    expect(allowed.family).toBe(4);

    // 7. R1-03 DNS Rebinding Pinning: dual-call DNS returning different IPs MUST be resolved ONCE
    //    and pinned directly to the approved IP on direct socket dial, HTTP proxy target URI, AND CONNECT authority!
    const receivedHosts: string[] = [];
    const targetServer = await startTempHttpServer((req, res) => {
      receivedHosts.push(String(req.headers.host ?? ''));
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain');
      res.end('pinned-ok');
    });
    const targetPort = new URL(targetServer.baseUrl).port;

    let rebindLookupCalls = 0;
    const rebindDns = async (_host: string) => {
      rebindLookupCalls += 1;
      // Call #1 returns approved test server IP; any illicit second lookup would return metadata IP!
      return rebindLookupCalls === 1 ? ['127.0.0.1'] : ['169.254.169.254'];
    };

    const pinnedOrigin = `http://rebind-pinned.example:${targetPort}`;
    const resolvedHops: Array<{ address: string; hostname: string }> = [];
    const directPinnedResp = await performSafeHttpRequest({
      url: `${pinnedOrigin}/check`,
      timeoutMs: 2_000,
      policy: {
        allowedOrigins: new Set([pinnedOrigin]),
        dnsLookup: rebindDns,
      },
      onHopResolved: (t) => resolvedHops.push({ address: t.address, hostname: t.hostname }),
    });
    const directBody = (await readSafeStreamToBuffer(directPinnedResp, 4096)).toString('utf8');
    expect(directBody).toBe('pinned-ok');
    expect(rebindLookupCalls).toBe(1); // ZERO secondary DNS lookup!
    expect(directPinnedResp.resolvedAddress).toBe('127.0.0.1');
    expect(resolvedHops).toEqual([{ address: '127.0.0.1', hostname: 'rebind-pinned.example' }]);
    expect(receivedHosts).toEqual([`rebind-pinned.example:${targetPort}`]); // Original Host header preserved!

    // 8. HTTP proxy & HTTPS CONNECT target MUST dial the validated IP literal (NOT domain name!) while preserving Host!
    const observedProxyHttpRequests: Array<{ url: string; host: string | undefined }> = [];
    const observedConnectAuthorities: string[] = [];
    const inspectingProxy = http.createServer((req, res) => {
      observedProxyHttpRequests.push({
        url: String(req.url ?? ''),
        host: req.headers.host,
      });
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain');
      res.end('proxy-pinned-ok');
    });
    inspectingProxy.on('connect', (req, socket) => {
      observedConnectAuthorities.push(String(req.url ?? ''));
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.destroy();
    });
    await new Promise<void>((resolve) => inspectingProxy.listen(0, '127.0.0.1', () => resolve()));
    cleanupTasks.push(() => new Promise<void>((r) => inspectingProxy.close(() => r())));
    const inspectingProxyUrl = `http://127.0.0.1:${(inspectingProxy.address() as AddressInfo).port}`;

    let proxyDnsCalls = 0;
    const publicPinnedDns = async () => {
      proxyDnsCalls += 1;
      return proxyDnsCalls === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
    };

    const proxyHttpResp = await performSafeHttpRequest({
      url: 'http://cdn-pin.example:8080/asset.bin',
      proxyUrl: inspectingProxyUrl,
      timeoutMs: 2_000,
      policy: { dnsLookup: publicPinnedDns },
    });
    expect((await readSafeStreamToBuffer(proxyHttpResp, 4096)).toString('utf8')).toBe('proxy-pinned-ok');
    expect(proxyDnsCalls).toBe(1);
    expect(observedProxyHttpRequests).toEqual([
      { url: 'http://93.184.216.34:8080/asset.bin', host: 'cdn-pin.example:8080' },
    ]);

    let connectDnsCalls = 0;
    await expect(
      performSafeHttpRequest({
        url: 'https://tls-pin.example:8443/model.safetensors',
        proxyUrl: inspectingProxyUrl,
        timeoutMs: 2_000,
        policy: {
          dnsLookup: async () => {
            connectDnsCalls += 1;
            return connectDnsCalls === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
          },
        },
      }),
    ).rejects.toThrow(/Proxy CONNECT failed/);
    expect(connectDnsCalls).toBe(1);
    expect(observedConnectAuthorities).toEqual(['93.184.216.34:8443']);

    // 9. R1-03 P0 & P1: Full 200 Connection Established HTTPS tunnel over BOTH `http://` AND `https://` proxies!
    //    Verifies inner request strictly rides the tunnel socket (zero direct dial / zero second DNS lookup),
    //    preserves SNI + Host, and encrypts outer `https://` proxy connection + Proxy-Authorization over TLS!
    const TEST_TLS_CERT = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBwDCCAWagAwIBAgIURS/m39ywzfU5qyIu+9pgbD7tjKQwCgYIKoZIzj0EAwIw',
      'GjEYMBYGA1UEAwwPdGxzLXBpbi5leGFtcGxlMB4XDTI2MTIwMzEyNDYwMVoXDTM2',
      'MTEzMDEyNDYwMVowGjEYMBYGA1UEAwwPdGxzLXBpbi5leGFtcGxlMFkwEwYHKoZI',
      'zj0CAQYIKoZIzj0DAQcDQgAE6+u7b1x0BOTv7iOubXbxE5Ee2qqI/PF2c/DW3jMJ',
      'urGL/7WJ/8HYms2BfZApSGRRUINtS+Kh0Gj0WMtjbtM4h6OBiTCBhjAdBgNVHQ4E',
      'FgQU0mhYpBT5Tja2u1zN0mF+k5v16ZgwHwYDVR0jBBgwFoAU0mhYpBT5Tja2u1zN',
      '0mF+k5v16ZgwDwYDVR0TAQH/BAUwAwEB/zAzBgNVHREELDAqgg90bHMtcGluLmV4',
      'YW1wbGWCEXByb3h5LXRscy5leGFtcGxlhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC',
      'IQCTj4J3dGl6VUSbm5PHkojspQvoVtfnks9ResuWilUQhgIgP2EDOKMnUQTvhAdU',
      'g73ZpZFdaO27oJwNL/D18kz8L00=',
      '-----END CERTIFICATE-----',
    ].join('\n');
    const TEST_TLS_KEY = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgq5KTxXcAqKqVfkNN',
      '877/8dDhS0k+mky6p0nn2tchWKyhRANCAATr67tvXHQE5O/uI65tdvETkR7aqoj8',
      '8XZz8NbeMwm6sYv/tYn/wdiazYF9kClIZFFQg21L4qHQaPRYy2Nu0ziH',
      '-----END ' + 'PRIVATE KEY-----',
    ].join('\n');

    const originObserved: Array<{
      sni: string | null;
      host: string | undefined;
      remotePort: number | undefined;
      path: string;
    }> = [];
    const originHttps = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (req, res) => {
      const tlsSock = req.socket as tls.TLSSocket;
      originObserved.push({
        sni: (tlsSock as tls.TLSSocket & { servername?: string }).servername ?? null,
        host: req.headers.host,
        remotePort: req.socket.remotePort,
        path: String(req.url ?? ''),
      });
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain');
      res.end('tunnel-200-ok');
    });
    await new Promise<void>((r) => originHttps.listen(0, '127.0.0.1', () => r()));
    cleanupTasks.push(() => new Promise<void>((r) => originHttps.close(() => r())));
    const originTlsPort = (originHttps.address() as AddressInfo).port;
    const pinnedTargetOrigin = `https://tls-pin.example:${originTlsPort}`;

    // 9a. HTTP CONNECT proxy -> 200 Connection Established -> inner TLS over tunnel socket
    const httpTunnelSockets: number[] = [];
    const realHttpProxy = http.createServer((_req, res) => {
      res.statusCode = 405;
      res.end();
    });
    realHttpProxy.on('connect', (req, clientSocket, head) => {
      expect(req.url).toBe(`127.0.0.1:${originTlsPort}`);
      const upstream = net.connect(originTlsPort, '127.0.0.1', () => {
        httpTunnelSockets.push(upstream.localPort ?? 0);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((r) => realHttpProxy.listen(0, '127.0.0.1', () => r()));
    cleanupTasks.push(() => new Promise<void>((r) => realHttpProxy.close(() => r())));
    const realHttpProxyUrl = `http://127.0.0.1:${(realHttpProxy.address() as AddressInfo).port}`;

    let tunnelDnsCalls = 0;
    const tunnelResp = await performSafeHttpRequest({
      url: `${pinnedTargetOrigin}/weights.safetensors`,
      proxyUrl: realHttpProxyUrl,
      timeoutMs: 3_000,
      policy: {
        allowedOrigins: new Set([pinnedTargetOrigin]),
        tlsCaCert: TEST_TLS_CERT,
        dnsLookup: async () => {
          tunnelDnsCalls += 1;
          return tunnelDnsCalls === 1 ? ['127.0.0.1'] : ['169.254.169.254'];
        },
      },
    });
    expect((await readSafeStreamToBuffer(tunnelResp, 4096)).toString('utf8')).toBe('tunnel-200-ok');
    expect(tunnelDnsCalls).toBe(1);
    expect(httpTunnelSockets).toHaveLength(1);
    expect(originObserved).toEqual([
      {
        sni: 'tls-pin.example',
        host: `tls-pin.example:${originTlsPort}`,
        remotePort: httpTunnelSockets[0], // Proves inner HTTPS rode the exact proxy tunnel socket!
        path: '/weights.safetensors',
      },
    ]);

    // 9b. HTTPS proxy (`https://user:pass@127.0.0.1:<port>`) -> outer connection MUST be TLS-encrypted!
    const httpsProxyObserved: Array<{
      encrypted: boolean;
      proxyAuth: string | undefined;
      authority: string;
      upstreamLocalPort: number;
    }> = [];
    const realHttpsProxy = https.createServer(
      { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
      (_req, res) => {
        res.statusCode = 405;
        res.end();
      },
    );
    realHttpsProxy.on('connect', (req, clientSocket, head) => {
      const encrypted = Boolean((req.socket as tls.TLSSocket).encrypted);
      const upstream = net.connect(originTlsPort, '127.0.0.1', () => {
        httpsProxyObserved.push({
          encrypted,
          proxyAuth: req.headers['proxy-authorization'],
          authority: String(req.url ?? ''),
          upstreamLocalPort: upstream.localPort ?? 0,
        });
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((r) => realHttpsProxy.listen(0, '127.0.0.1', () => r()));
    cleanupTasks.push(() => new Promise<void>((r) => realHttpsProxy.close(() => r())));
    const httpsProxyPort = (realHttpsProxy.address() as AddressInfo).port;
    const realHttpsProxyUrl = `https://proxyuser:proxypass@127.0.0.1:${httpsProxyPort}`;

    let httpsProxyDnsCalls = 0;
    const httpsTunnelResp = await performSafeHttpRequest({
      url: `${pinnedTargetOrigin}/via-tls-proxy`,
      proxyUrl: realHttpsProxyUrl,
      timeoutMs: 3_000,
      policy: {
        allowedOrigins: new Set([pinnedTargetOrigin]),
        tlsCaCert: TEST_TLS_CERT,
        dnsLookup: async () => {
          httpsProxyDnsCalls += 1;
          return httpsProxyDnsCalls === 1 ? ['127.0.0.1'] : ['169.254.169.254'];
        },
      },
    });
    expect((await readSafeStreamToBuffer(httpsTunnelResp, 4096)).toString('utf8')).toBe('tunnel-200-ok');
    expect(httpsProxyDnsCalls).toBe(1);
    expect(httpsProxyObserved).toEqual([
      {
        encrypted: true,
        proxyAuth: `Basic ${Buffer.from('proxyuser:proxypass').toString('base64')}`,
        authority: `127.0.0.1:${originTlsPort}`,
        upstreamLocalPort: httpsProxyObserved[0]!.upstreamLocalPort,
      },
    ]);
    expect(originObserved.at(-1)).toEqual({
      sni: 'tls-pin.example',
      host: `tls-pin.example:${originTlsPort}`,
      remotePort: httpsProxyObserved[0]!.upstreamLocalPort,
      path: '/via-tls-proxy',
    });
  });

  it('R1-04: rejects SVG & disguised active cover responses (415) and enforces nosniff + sandbox CSP on valid raster covers', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'r1-04-'));
    cleanupTasks.push(() => rm(tmpDir, { recursive: true, force: true }));

    const realPng = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 7, arch: 'krea2' });
    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'utf8',
    );
    const validLora = createValidSafetensorsBuffer();

    const mockSource = await startTempHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'svg-cover',
                title: 'SVG Cover LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'svg_cover.safetensors',
                sizeBytes: validLora.buffer.length,
                coverUrl: `${mockSource.baseUrl}/cover-svg`,
                downloadUrl: `${mockSource.baseUrl}/file.safetensors`,
              },
              {
                id: 'svg-as-png',
                title: 'SVG Disguised PNG LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'svg_png.safetensors',
                sizeBytes: validLora.buffer.length,
                coverUrl: `${mockSource.baseUrl}/cover-svg-as-png`,
                downloadUrl: `${mockSource.baseUrl}/file.safetensors`,
              },
              {
                id: 'real-png',
                title: 'Valid PNG Cover LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'real_png.safetensors',
                sizeBytes: validLora.buffer.length,
                coverUrl: `${mockSource.baseUrl}/cover-png`,
                downloadUrl: `${mockSource.baseUrl}/file.safetensors`,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/cover-svg') {
        res.statusCode = 200;
        res.setHeader('content-type', 'image/svg+xml');
        res.end(svgPayload);
        return;
      }
      if (u.pathname === '/cover-svg-as-png') {
        res.statusCode = 200;
        res.setHeader('content-type', 'image/png'); // Lies about Content-Type!
        res.end(svgPayload);
        return;
      }
      if (u.pathname === '/cover-png') {
        res.statusCode = 200;
        res.setHeader('content-type', 'image/png');
        res.end(realPng);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const harness = createMockHostHarness({
      config: { comfySharedDir: tmpDir, simulatorMode: 'disabled' },
      runtimeDeps: {
        loraEndpoints: {
          modelscopeProbeUrl: `${mockSource.baseUrl}/probe`,
          modelscopeSearchUrl: `${mockSource.baseUrl}/search`,
          liblibProbeUrl: `${mockSource.baseUrl}/probe`,
          liblibSearchUrl: `${mockSource.baseUrl}/search`,
        },
      },
    });

    const searchRes = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: 'Cover',
      arch: 'krea2',
      domesticOnly: true,
    });
    expect(searchRes.statusCode).toBe(200);
    const candidates = searchRes.json<{ candidates: Array<{ candidateId: string; filename: string }> }>().candidates;
    const svgCand = candidates.find((c) => c.filename === 'svg_cover.safetensors')!;
    const disguisedCand = candidates.find((c) => c.filename === 'svg_png.safetensors')!;
    const realCand = candidates.find((c) => c.filename === 'real_png.safetensors')!;

    // 1. Explicit SVG rejected with 415
    const svgRes = await harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(svgCand.candidateId)}`,
    );
    expect(svgRes.statusCode).toBe(415);
    expect(svgRes.json().code).toBe('E_LORA_UNSUPPORTED_MEDIA');

    // 2. SVG disguised as image/png rejected with 415 via magic-byte check
    const disguisedRes = await harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(disguisedCand.candidateId)}`,
    );
    expect(disguisedRes.statusCode).toBe(415);

    // 3. Valid PNG returns 200 with nosniff + sandbox CSP headers
    const okRes = await harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(realCand.candidateId)}`,
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.getHeader('content-type')).toBe('image/png');
    expect(okRes.getHeader('x-content-type-options')).toBe('nosniff');
    expect(okRes.getHeader('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(okRes.buffer().equals(realPng)).toBe(true);

    // 4. R1-04 Real decodable samples + tail/payload/resource-ceiling checks across ALL 5 raster formats (PNG/JPEG/WebP/GIF/AVIF)
    expect(sniffSafeRasterImage(realPng)).toEqual({ mime: 'image/png', width: 32, height: 32 });
    expect(sniffSafeRasterImage(realPng.subarray(0, realPng.length - 6))).toBeNull();
    expect(sniffSafeRasterImage(realPng.subarray(0, 33))).toBeNull();

    // Real libjpeg 16x16 sample (with DQT + SOF0 + DHT + SOS + scan + EOI) passes; missing EOI fails!
    const validJpeg = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCsSSSSck9SaSiivtUraI+Pbvqz/9k=',
      'base64',
    );
    expect(sniffSafeRasterImage(validJpeg)).toEqual({ mime: 'image/jpeg', width: 16, height: 16 });
    expect(sniffSafeRasterImage(validJpeg.subarray(0, validJpeg.length - 2))).toBeNull();

    // Real libwebp 16x16 sample passes; truncated RIFF fails!
    const validWebp = Buffer.from(
      'UklGRkgAAABXRUJQVlA4IDwAAAAwAgCdASoQABAAAUAmJbACdLoB+AH4AARoAAD+4MLO9vPv4X/1d2DdP71d6ggPzYP/o3esUqUngP20AAA=',
      'base64',
    );
    expect(sniffSafeRasterImage(validWebp)).toEqual({ mime: 'image/webp', width: 16, height: 16 });
    expect(sniffSafeRasterImage(validWebp.subarray(0, validWebp.length - 2))).toBeNull();

    // Real giflib 16x16 sample with GCT + LZW bitstream + 0x3B trailer passes; missing 0x3B fails!
    const validGif = Buffer.from(
      'R0lGODdhEAAQAIEAAP+AACqI4AAAAAAAACwAAAAAEAAQAEAIHgABBBhIsKDBgwgTKlzIsKHDhxAjSpxIsaLFiwMDAgA7',
      'base64',
    );
    expect(sniffSafeRasterImage(validGif)).toEqual({ mime: 'image/gif', width: 16, height: 16 });
    expect(sniffSafeRasterImage(validGif.subarray(0, validGif.length - 1))).toBeNull();

    // Real libavif 16x16 sample (`ftyp + meta(hdlr=pict, pitm, iloc, infe=av01, ispe=16x16, av1C) + mdat(AV1 OBUs)`) passes;
    // synthetic zero-meta AVIF, ftyp-only, oversized ispe (>64MP), and truncated mdat ALL fail!
    const validAvif = Buffer.from(
      'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAALAAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAEAAAABAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAANG1kYXQSAAoJGAz/2iAhoNCAMh1FMeHhmUCCCCeUAAAAjhOmwhaKPXxcfpSWPA4sYA==',
      'base64',
    );
    expect(sniffSafeRasterImage(validAvif)).toEqual({ mime: 'image/avif', width: 16, height: 16 });
    expect(sniffSafeRasterImage(validAvif.subarray(0, validAvif.length - 3))).toBeNull();

    const makeBox = (type: string, payload: Buffer): Buffer => {
      const b = Buffer.alloc(8 + payload.length);
      b.writeUInt32BE(b.length, 0);
      b.write(type, 4, 'ascii');
      payload.copy(b, 8);
      return b;
    };
    const ftypBox = makeBox('ftyp', Buffer.from('avif\0\0\0\0mif1avif', 'ascii'));
    const zeroMetaAvif = Buffer.concat([
      ftypBox,
      makeBox('meta', Buffer.alloc(12, 0)),
      makeBox('mdat', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])),
    ]);
    expect(sniffSafeRasterImage(ftypBox)).toBeNull();
    expect(sniffSafeRasterImage(zeroMetaAvif)).toBeNull(); // R1-04 P2: zeroed meta without valid image item MUST reject!

    // Oversized AVIF `ispe` (16384 x 8192 = 134 MP > 64 MP ceiling) MUST reject!
    const oversizedAvif = Buffer.from(validAvif);
    const ispeIdx = oversizedAvif.indexOf(Buffer.from('ispe', 'ascii'));
    expect(ispeIdx).toBeGreaterThan(0);
    oversizedAvif.writeUInt32BE(16384, ispeIdx + 8);
    oversizedAvif.writeUInt32BE(8192, ispeIdx + 12);
    expect(sniffSafeRasterImage(oversizedAvif)).toBeNull();

    // 5. R1-04 P2: Valid Adam7 interlaced PNGs (`256x256` 8-bit RGBA = 262,624 inflated bytes across 7 passes,
    //    plus tiny `3x3` RGBA with empty early passes) MUST pass both `sniffSafeRasterImage` and `/api/lora/cover`,
    //    while corrupted Adam7 scanline filter bytes MUST reject!
    const encodeAdam7RgbaPng = (width: number, height: number, badLastPassFilter = false): Buffer => {
      const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
      const crc32 = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const mkChunk = (type: string, data: Buffer): Buffer => {
        const t = Buffer.from(type, 'ascii');
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
        return Buffer.concat([len, t, data, crc]);
      };

      const passes = [
        [0, 8, 0, 8],
        [4, 8, 0, 8],
        [0, 4, 4, 8],
        [2, 4, 0, 4],
        [0, 2, 2, 4],
        [1, 2, 0, 2],
        [0, 1, 1, 2],
      ] as const;
      const subBuffers: Buffer[] = [];
      for (let pIdx = 0; pIdx < passes.length; pIdx += 1) {
        const [x0, dx, y0, dy] = passes[pIdx]!;
        if (width <= x0 || height <= y0) continue;
        const pw = Math.ceil((width - x0) / dx);
        const ph = Math.ceil((height - y0) / dy);
        const rowBytes = 1 + pw * 4;
        const passBuf = Buffer.alloc(rowBytes * ph);
        for (let r = 0; r < ph; r += 1) {
          const rowStart = r * rowBytes;
          passBuf[rowStart] = badLastPassFilter && pIdx === 6 && r === ph - 1 ? 9 : (r % 5);
          for (let c = 0; c < pw; c += 1) {
            const px = rowStart + 1 + c * 4;
            passBuf[px] = (c + r + pIdx * 17) & 0xff;
            passBuf[px + 1] = (c * 3 + r) & 0xff;
            passBuf[px + 2] = (r * 5 + pIdx) & 0xff;
            passBuf[px + 3] = 255;
          }
        }
        subBuffers.push(passBuf);
      }

      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(height, 4);
      ihdr[8] = 8; // 8-bit
      ihdr[9] = 6; // RGBA
      ihdr[10] = 0;
      ihdr[11] = 0;
      ihdr[12] = 1; // Adam7 interlaced!
      return Buffer.concat([
        PNG_SIG,
        mkChunk('IHDR', ihdr),
        mkChunk('IDAT', deflateSync(Buffer.concat(subBuffers))),
        mkChunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const adam7Rgba256 = encodeAdam7RgbaPng(256, 256);
    expect(sniffSafeRasterImage(adam7Rgba256)).toEqual({
      mime: 'image/png',
      width: 256,
      height: 256,
    });
    const adam7Tiny3x3 = encodeAdam7RgbaPng(3, 3);
    expect(sniffSafeRasterImage(adam7Tiny3x3)).toEqual({
      mime: 'image/png',
      width: 3,
      height: 3,
    });
    const badFilterAdam7 = encodeAdam7RgbaPng(256, 256, true);
    expect(sniffSafeRasterImage(badFilterAdam7)).toBeNull();

    // End-to-end `/api/lora/cover` proxy accepts 256x256 Adam7 interlaced PNG cover!
    const adam7CoverServer = await startTempHttpServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'adam7-cover',
                title: 'Adam7 Interlaced Cover LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'adam7_cover.safetensors',
                sizeBytes: validLora.buffer.length,
                coverUrl: `${adam7CoverServer.baseUrl}/adam7.png`,
                downloadUrl: `${adam7CoverServer.baseUrl}/file.safetensors`,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/adam7.png') {
        res.statusCode = 200;
        res.setHeader('content-type', 'image/png');
        res.end(adam7Rgba256);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    const adam7Harness = createMockHostHarness({
      config: { comfySharedDir: tmpDir, simulatorMode: 'disabled' },
      runtimeDeps: {
        loraEndpoints: {
          modelscopeProbeUrl: `${adam7CoverServer.baseUrl}/probe`,
          modelscopeSearchUrl: `${adam7CoverServer.baseUrl}/search`,
          liblibProbeUrl: `${adam7CoverServer.baseUrl}/probe`,
          liblibSearchUrl: `${adam7CoverServer.baseUrl}/search`,
        },
      },
    });
    const adam7Search = await adam7Harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: 'Adam7',
      arch: 'krea2',
      domesticOnly: true,
    });
    const adam7Cand = adam7Search.json<{ candidates: Array<{ candidateId: string }> }>().candidates[0]!;
    const adam7CoverRes = await adam7Harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(adam7Cand.candidateId)}`,
    );
    expect(adam7CoverRes.statusCode).toBe(200);
    expect(adam7CoverRes.getHeader('content-type')).toBe('image/png');
    expect(adam7CoverRes.buffer().equals(adam7Rgba256)).toBe(true);
  });

  it('R1-05: enforces canonical realpath boundary against Windows junctions/symlinks for /api/media/view and training image reads', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-05-'));
    cleanupTasks.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const sharedDir = path.join(tmpRoot, 'ComfyUI-Shared');
    const outputDir = path.join(sharedDir, 'output');
    const outsideDir = path.join(tmpRoot, 'outside-secret');
    await mkdir(outputDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const normalPng = encodeDeterministicPng({ width: 24, height: 24, step: 4, totalSteps: 4, seed: 3, arch: 'krea2' });
    const secretPng = encodeDeterministicPng({ width: 24, height: 24, step: 4, totalSteps: 4, seed: 99, arch: 'illustrious' });
    await writeFile(path.join(outputDir, 'safe_render.png'), normalPng);
    await writeFile(path.join(outputDir, 'notes.txt'), 'not-an-image', 'utf8');
    await writeFile(path.join(outsideDir, 'secret.png'), secretPng);

    // Create a Windows directory junction (works without Administrator privilege on Windows!) or POSIX symlink
    const escapeLink = path.join(outputDir, 'linked_escape');
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

    const trainerSim = new TrainerCloudSimulator();
    await trainerSim.start();
    cleanupTasks.push(() => trainerSim.stop());

    const harness = createMockHostHarness({
      config: { comfySharedDir: sharedDir, simulatorMode: 'disabled' },
      runtimeDeps: { trainerCloudWorkerBaseUrl: trainerSim.baseUrl },
    });

    // 1. Ordinary PNG inside output/ succeeds with nosniff + sandbox CSP
    const okMedia = await harness.request('GET', '/comfy-scratch/api/media/view?filename=safe_render.png&type=output');
    expect(okMedia.statusCode).toBe(200);
    expect(okMedia.getHeader('content-type')).toBe('image/png');
    expect(okMedia.getHeader('x-content-type-options')).toBe('nosniff');
    expect(okMedia.getHeader('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(okMedia.buffer().equals(normalPng)).toBe(true);

    // 2. Junction/symlink escaping output/ MUST return 403!
    const escapedMedia = await harness.request(
      'GET',
      '/comfy-scratch/api/media/view?filename=secret.png&subfolder=linked_escape&type=output',
    );
    expect(escapedMedia.statusCode).toBe(403);

    // 3. Non-raster extension (.txt) inside output/ MUST return 403!
    const nonImageMedia = await harness.request(
      'GET',
      '/comfy-scratch/api/media/view?filename=notes.txt&type=output',
    );
    expect(nonImageMedia.statusCode).toBe(403);

    // 4. Training staged image read: normal image returns 200 with nosniff + sandbox CSP;
    //    replacing session staging subdir with junction escape returns 403!
    const createSess = await harness.request('POST', '/comfy-scratch/api/training/session', {
      baseArch: 'krea2',
      triggerWord: 'path_test',
    });
    const sessionId = createSess.json<{ session: { sessionId: string } }>().session.sessionId;
    const importRes = await harness.request('POST', '/comfy-scratch/api/training/dataset/import', {
      sessionId,
      mode: 'local_drop',
      files: [{ filename: 'legit.png', base64: normalPng.toString('base64') }],
    });
    const imageId = importRes.json<{ session: { images: Array<{ imageId: string; filename: string }> } }>().session.images[0]!.imageId;

    const okTrainImg = await harness.request(
      'GET',
      `/comfy-scratch/api/training/image?sessionId=${encodeURIComponent(sessionId)}&imageId=${encodeURIComponent(imageId)}`,
    );
    expect(okTrainImg.statusCode).toBe(200);
    expect(okTrainImg.getHeader('x-content-type-options')).toBe('nosniff');
    expect(okTrainImg.getHeader('content-security-policy')).toBe("default-src 'none'; sandbox");

    // Replace session staging directory with a Windows junction/symlink pointing to outsideDir -> MUST return 403!
    const stagingDir = path.join(sharedDir, 'datasets', sessionId);
    const stagedFilename = importRes.json<{ session: { images: Array<{ filename: string }> } }>().session.images[0]!.filename;
    const escapedStagingTarget = path.join(tmpRoot, 'escaped-staging');
    await mkdir(escapedStagingTarget, { recursive: true });
    await writeFile(path.join(escapedStagingTarget, stagedFilename), secretPng);
    await rm(stagingDir, { recursive: true, force: true });
    await symlink(escapedStagingTarget, stagingDir, process.platform === 'win32' ? 'junction' : 'dir');

    const escapedTrainImg = await harness.request(
      'GET',
      `/comfy-scratch/api/training/image?sessionId=${encodeURIComponent(sessionId)}&imageId=${encodeURIComponent(imageId)}`,
    );
    expect(escapedTrainImg.statusCode).toBe(403);
    expect(escapedTrainImg.json().code).toBe('PATH_TRAVERSAL');

    // 5. R1-05 TOCTOU handle-bound check: swapping file inode between open() and (dev, ino) verification MUST reject!
    const raceFilePath = path.join(outputDir, 'race_target.png');
    const replacementPath = path.join(outputDir, 'race_replacement.png');
    await writeFile(raceFilePath, normalPng);
    await writeFile(replacementPath, secretPng);
    await expect(
      readFileWithinRealRoot(outputDir, raceFilePath, {
        onAfterOpen: async () => {
          // Swap target filename to a different file (different inode) while FileHandle is open!
          await rename(raceFilePath, path.join(outputDir, 'race_moved_aside.png'));
          await rename(replacementPath, raceFilePath);
        },
      }),
    ).rejects.toBeInstanceOf(PathBoundaryViolationError);

    // 6. R1-05 P1: Parent directory mutation / junction flip-flop between verification passes MUST reject!
    const subDir = path.join(outputDir, 'mutable_sub');
    await mkdir(subDir, { recursive: true });
    const nestedFile = path.join(subDir, 'nested_safe.png');
    await writeFile(nestedFile, normalPng);
    // Give the sibling mutation a distinct starting mtime even within one filesystem clock tick.
    await utimes(subDir, new Date(0), new Date(0));
    await expect(
      readFileWithinRealRoot(outputDir, nestedFile, {
        onBetweenVerifyPasses: async () => {
          // Mutate parent directory `subDir` (e.g. create/unlink sibling inside `subDir`, altering unforgeable dir ctimeNs/mtimeNs)
          const probe = path.join(subDir, 'flip_probe.tmp');
          await writeFile(probe, 'x');
          await rm(probe, { force: true });
        },
      }),
    ).rejects.toBeInstanceOf(PathBoundaryViolationError);
  });

  it('R1-06: rejects missing, array, comma-joined, same-site, and cross-site Sec-Fetch-Site headers on all write methods (POST/PUT/DELETE) with 403', async () => {
    // Unit-level validator checks
    expect(isAllowedWriteSecFetchSite(undefined)).toBe(false);
    expect(isAllowedWriteSecFetchSite('')).toBe(false);
    expect(isAllowedWriteSecFetchSite('same-site')).toBe(false);
    expect(isAllowedWriteSecFetchSite('cross-site')).toBe(false);
    expect(isAllowedWriteSecFetchSite('same-origin, cross-site')).toBe(false);
    expect(isAllowedWriteSecFetchSite('same-origin, same-origin')).toBe(false);
    expect(isAllowedWriteSecFetchSite(['same-origin', 'cross-site'])).toBe(false);
    expect(isAllowedWriteSecFetchSite(['same-origin', 'same-origin'])).toBe(false);
    expect(isAllowedWriteSecFetchSite('same-origin')).toBe(true);
    expect(isAllowedWriteSecFetchSite('none')).toBe(true);
    expect(isAllowedWriteSecFetchSite('SAME-ORIGIN')).toBe(true);
    expect(isAllowedWriteSecFetchSite(['same-origin'])).toBe(true);

    // End-to-end HTTP route checks across POST, PUT, AND DELETE
    const harness = createMockHostHarness({ config: { simulatorMode: 'rx9070xt_twin' } });
    const badHeadersList: IncomingHttpHeaders[] = [
      { 'x-test-auth': 'valid' }, // missing sec-fetch-site
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'same-site' },
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'cross-site' },
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'same-origin, cross-site' },
      {
        'x-test-auth': 'valid',
        'sec-fetch-site': ['same-origin', 'cross-site'] as unknown as string,
      },
    ];

    for (const headers of badHeadersList) {
      const postRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {}, headers);
      expect(postRes.statusCode).toBe(403);
      const putRes = await harness.request(
        'PUT',
        '/comfy-scratch/api/workspace',
        { workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting') },
        headers,
      );
      expect(putRes.statusCode).toBe(403);
      const delRes = await harness.request('DELETE', '/comfy-scratch/api/workspace', undefined, headers);
      expect(delRes.statusCode).toBe(403);
    }

    // Valid single values ('same-origin' & 'none') pass the write fence on POST & DELETE
    const sameOriginRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'same-origin' },
    );
    expect(sameOriginRes.statusCode).toBe(200);

    const noneRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'none' },
    );
    expect(noneRes.statusCode).toBe(200);

    const delSameOriginRes = await harness.request(
      'DELETE',
      '/comfy-scratch/api/workspace',
      undefined,
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'same-origin' },
    );
    expect(delSameOriginRes.statusCode).not.toBe(403);

    const delNoneRes = await harness.request(
      'DELETE',
      '/comfy-scratch/api/workspace',
      undefined,
      { 'x-test-auth': 'valid', 'sec-fetch-site': 'none' },
    );
    expect(delNoneRes.statusCode).not.toBe(403);

    // v0.2.2: Legacy DSH Desktop `forwardWebRequest` (strips Sec-Fetch-Site & Origin, preserves X-Comfy-Scratch-Client: 1)
    // and plain-HTTP LAN (`Origin === Host` + `X-Comfy-Scratch-Client: 1`) pass, while cross-origin Origin or forged cross-site still 403!
    const legacyDesktopRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      { 'x-test-auth': 'valid', 'x-comfy-scratch-client': '1' },
    );
    expect(legacyDesktopRes.statusCode).toBe(200);

    const lanSameOriginRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      {
        'x-test-auth': 'valid',
        host: '192.168.1.50:9991',
        origin: 'http://192.168.1.50:9991',
        'x-comfy-scratch-client': '1',
      },
    );
    expect(lanSameOriginRes.statusCode).toBe(200);

    const lanCrossOriginRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      {
        'x-test-auth': 'valid',
        host: '192.168.1.50:9991',
        origin: 'http://evil.example:9991',
        'x-comfy-scratch-client': '1',
      },
    );
    expect(lanCrossOriginRes.statusCode).toBe(403);

    const crossSiteWithCustomHeaderRes = await harness.request(
      'POST',
      '/comfy-scratch/api/workspace/compile',
      {},
      {
        'x-test-auth': 'valid',
        'sec-fetch-site': 'cross-site',
        'x-comfy-scratch-client': '1',
      },
    );
    expect(crossSiteWithCustomHeaderRes.statusCode).toBe(403);
  });

  it('R1-07: defaults inpaint maskAreaKnown to false, measures real ComfyUI-Shared/input PNG alpha coverage + SHA-256 fingerprint, and blocks forged/changed/missing masks', async () => {
    // 1. Default catalog param MUST be maskAreaKnown: false
    expect(BLOCK_CATALOG.image_load_inpaint_mask.defaultParams.maskAreaKnown).toBe(false);

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-07-'));
    cleanupTasks.push(() => rm(tmpRoot, { recursive: true, force: true }));
    const inputDir = path.join(tmpRoot, 'input');
    await mkdir(inputDir, { recursive: true });

    const smallMaskPng = encodeTestRgbaMaskPng(20, 20, 0.1); // 10% real alpha mask
    const largeMaskPng = encodeTestRgbaMaskPng(20, 20, 0.4); // 40% real alpha mask (>= 25% Redline 3!)
    const rgbNoAlphaPng = encodeDeterministicPng({ width: 20, height: 20, step: 4, totalSteps: 4, seed: 2, arch: 'krea2' });

    await writeFile(path.join(inputDir, 'subject.png'), rgbNoAlphaPng);
    await writeFile(path.join(inputDir, 'small_mask.png'), smallMaskPng);
    await writeFile(path.join(inputDir, 'large_mask.png'), largeMaskPng);
    await writeFile(path.join(inputDir, 'no_alpha.png'), rgbNoAlphaPng);

    const makeInpaintWorkspace = (
      maskPath: string,
      forgedParams?: { maskAreaKnown?: boolean; maskAreaRatio?: number; maskMeasuredSource?: string },
    ): ScratchWorkspaceAst => {
      const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });
      return {
        ...base,
        blocks: {
          ...base.blocks,
          prompt_pos_1: { ...base.blocks.prompt_pos_1!, nextId: 'inpaint_1' },
          inpaint_1: {
            id: 'inpaint_1',
            kind: 'image_load_inpaint_mask',
            category: 'image_io',
            arch: 'krea2',
            params: {
              imagePath: 'subject.png',
              maskPath,
              maskAreaKnown: forgedParams?.maskAreaKnown ?? false,
              maskAreaRatio: forgedParams?.maskAreaRatio ?? 0,
              ...(forgedParams?.maskMeasuredSource
                ? { maskMeasuredSource: forgedParams.maskMeasuredSource }
                : {}),
            },
            inputs: { vae_in: 'model_1' },
            nextId: 'sampler_1',
          },
          sampler_1: {
            ...base.blocks.sampler_1!,
            params: {
              ...base.blocks.sampler_1!.params,
              cfg: 2.0,
              cfgExpertUnlocked: true,
            },
          },
        },
      };
    };

    const harness = createMockHostHarness({
      config: { comfySharedDir: tmpRoot, simulatorMode: 'disabled' },
    });

    // 2. Small real mask PNG (10%): Host measures real ratio & binds SHA-256 fingerprint -> allowed with WARN
    const smallWs = makeInpaintWorkspace('small_mask.png');
    const smallRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {
      workspace: smallWs,
    });
    expect(smallRes.statusCode).toBe(200);
    const smallBody = smallRes.json<{
      ok: boolean;
      workspace: ScratchWorkspaceAst;
      compiled: { ok: boolean; diagnostics: Array<{ code: string; severity: string }> };
    }>();
    expect(smallBody.compiled.ok).toBe(true);
    const measuredBlock = smallBody.workspace.blocks.inpaint_1!;
    expect(measuredBlock.params.maskAreaKnown).toBe(true);
    expect(Number(measuredBlock.params.maskAreaRatio)).toBeCloseTo(0.1, 3);
    const expectedSmallFp = `sha256:${createHash('sha256').update(smallMaskPng).digest('hex')}`;
    expect(measuredBlock.params.maskFingerprint).toBe(expectedSmallFp);

    // 3. Large real mask PNG (40%) with FORGED client AST claiming 0.05 & known=true -> Host MUST statically BLOCK!
    const forgedLargeWs = makeInpaintWorkspace('large_mask.png', {
      maskAreaKnown: true,
      maskAreaRatio: 0.05,
    });
    const forgedSubmit = await harness.request('POST', '/comfy-scratch/api/queue/submit', {
      workspace: forgedLargeWs,
      userApproved: true,
    });
    expect(forgedSubmit.statusCode).toBe(422);
    expect(
      forgedSubmit
        .json<{ compiled: { diagnostics: Array<{ code: string; severity: string }> } }>()
        .compiled.diagnostics.some(
          (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
        ),
    ).toBe(true);
    // Assert zero background side effect: queue remains empty!
    const queueAfterBlock = await harness.request('GET', '/comfy-scratch/api/queue');
    expect(queueAfterBlock.json<{ jobs: unknown[] }>().jobs).toHaveLength(0);

    // 4. Changing maskPath on the previously measured workspace immediately invalidates the old ratio even in pure compile!
    const swappedWs: ScratchWorkspaceAst = {
      ...smallBody.workspace,
      blocks: {
        ...smallBody.workspace.blocks,
        inpaint_1: {
          ...measuredBlock,
          params: {
            ...measuredBlock.params,
            maskPath: 'different_unmeasured.png', // changed image while old ratio=0.1 still cached!
          },
        },
      },
    };
    const pureSwappedCompiled = compileWorkspaceAst(swappedWs);
    expect(pureSwappedCompiled.ok).toBe(false);
    expect(
      pureSwappedCompiled.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // 5. Overwriting small_mask.png on disk with large mask content invalidates fingerprint on next Host compile -> BLOCK!
    await writeFile(path.join(inputDir, 'small_mask.png'), largeMaskPng);
    const remeasured = await measureWorkspaceInpaintMasks(smallBody.workspace, inputDir);
    expect(remeasured.measuredMasks.inpaint_1?.fingerprint).not.toBe(expectedSmallFp);
    expect(remeasured.measuredMasks.inpaint_1?.maskAreaRatio).toBeCloseTo(0.4, 3);
    const overwrittenRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {
      workspace: smallBody.workspace,
    });
    expect(overwrittenRes.json<{ compiled: { ok: boolean } }>().compiled.ok).toBe(false);

    // 6. Missing mask file or RGB PNG without Alpha channel -> fail-closed unknown area BLOCK!
    for (const badMask of ['does_not_exist.png', 'no_alpha.png']) {
      const badRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {
        workspace: makeInpaintWorkspace(badMask, { maskAreaKnown: true, maskAreaRatio: 0.05 }),
      });
      expect(badRes.json<{ compiled: { ok: boolean } }>().compiled.ok).toBe(false);
    }

    // 7. R1-07 P0: Missing or path-escaped separate reference image (`imagePath`) MUST fail closed (ZERO fallback to rawImagePath)!
    const missingRefWs: ScratchWorkspaceAst = {
      ...smallWs,
      blocks: {
        ...smallWs.blocks,
        inpaint_1: {
          ...smallWs.blocks.inpaint_1!,
          params: {
            ...smallWs.blocks.inpaint_1!.params,
            imagePath: 'missing_subject_ref.png',
            maskPath: 'live_mask_check.png',
          },
        },
      },
    };
    await writeFile(path.join(inputDir, 'live_mask_check.png'), smallMaskPng);
    const missingRefRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {
      workspace: missingRefWs,
    });
    expect(missingRefRes.json<{ compiled: { ok: boolean } }>().compiled.ok).toBe(false);

    const escapedRefWs: ScratchWorkspaceAst = {
      ...smallWs,
      blocks: {
        ...smallWs.blocks,
        inpaint_1: {
          ...smallWs.blocks.inpaint_1!,
          params: {
            ...smallWs.blocks.inpaint_1!.params,
            imagePath: '../outside_ref.png',
            maskPath: 'live_mask_check.png',
          },
        },
      },
    };
    await writeFile(path.join(tmpRoot, 'outside_ref.png'), rgbNoAlphaPng);
    const escapedRefRes = await harness.request('POST', '/comfy-scratch/api/workspace/compile', {
      workspace: escapedRefWs,
    });
    expect(escapedRefRes.json<{ compiled: { ok: boolean } }>().compiled.ok).toBe(false);

    // 8. R1-07 P0: Write-isolated snapshot directory OUTSIDE `ComfyUI-Shared/input` + read-only snapshots + external `/upload/image`!
    const isolatedFrozenDir = path.join(tmpRoot, 'private-frozen-inputs');
    await writeFile(path.join(inputDir, 'live_mask.png'), smallMaskPng);
    const smallShaHex = createHash('sha256').update(smallMaskPng).digest('hex');
    const subjectShaHex = createHash('sha256').update(rgbNoAlphaPng).digest('hex');
    const expectedFrozenRel = `_frozen_masks/${smallShaHex}.png`;
    const expectedFrozenSubjectRel = `_frozen_masks/${subjectShaHex}.png`;

    const capturedSubmission: { prompt: ComfyPromptGraph | null } = { prompt: null };
    const uploadedExternalImages: string[] = [];
    let resolveSubmitted!: () => void;
    const submittedDone = new Promise<void>((r) => {
      resolveSubmitted = r;
    });

    const mockComfyClient = {
      async probeReady() {
        return true;
      },
      async uploadInputImage(params: { filename: string; subfolder?: string }) {
        uploadedExternalImages.push(`${params.subfolder ?? ''}/${params.filename}`);
        return { name: params.filename, subfolder: params.subfolder ?? '', type: 'input' };
      },
      async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
        // Concurrent attacker/editor overwrites mutable `live_mask.png` AND `subject.png` in `ComfyUI-Shared/input`,
        // and cannot find `_frozen_masks` inside `ComfyUI-Shared/input`!
        await writeFile(path.join(inputDir, 'live_mask.png'), largeMaskPng);
        await writeFile(path.join(inputDir, 'subject.png'), largeMaskPng);
        setTimeout(() => {
          params.onEvent({ kind: 'execution_success', promptId: lastPromptId });
        }, 5);
        return {
          clientId: params.clientId,
          wsUrl: 'ws://mock',
          isOpen: true,
          close() {},
        };
      },
      async submitPrompt(params: { prompt: ComfyPromptGraph; promptId?: string }) {
        lastPromptId = params.promptId ?? 'p_mask';
        capturedSubmission.prompt = params.prompt;
        resolveSubmitted();
        return { promptId: lastPromptId, number: 1, nodeErrors: {} };
      },
      async getHistory() {
        return null;
      },
      async freeMemory() {},
    } as unknown as ComfyClient;
    let lastPromptId = 'p_mask';

    const schedSettings = createHostSettingsReader({
      comfySharedDir: tmpRoot,
      simulatorMode: 'disabled',
      autoPurgeIdleMs: 60_000,
    });
    const pm = new ProcessManager({
      settings: schedSettings,
      probeReady: async () => true, // Attaches as external instance -> also exercises `uploadInputImage`!
      runtimeTempDir: path.join(tmpRoot, 'pm-runtime-temp'),
    });
    const watchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    const scheduler = new QueueScheduler({
      settings: schedSettings,
      comfyClient: mockComfyClient,
      processManager: pm,
      watchdog,
      getActiveInputDir: () => inputDir,
      getActiveFrozenInputDir: () => isolatedFrozenDir,
    });
    cleanupTasks.push(async () => {
      watchdog.dispose();
      await scheduler.dispose();
    });

    const liveWs = makeInpaintWorkspace('live_mask.png');
    const enq = scheduler.submitWorkspace({ workspace: liveWs, userApproved: true });
    expect(enq.accepted).toBe(true);
    await submittedDone;

    // Both `LoadImageMask` AND `LoadImage` MUST bind to isolated `_frozen_masks/<sha256>.png` snapshots!
    const maskNode = Object.values(capturedSubmission.prompt ?? {}).find(
      (n) => n.class_type === 'LoadImageMask',
    );
    const imgNode = Object.values(capturedSubmission.prompt ?? {}).find(
      (n) => n.class_type === 'LoadImage',
    );
    expect(maskNode?.inputs.image).toBe(expectedFrozenRel);
    expect(imgNode?.inputs.image).toBe(expectedFrozenSubjectRel);

    // Snapshots live strictly OUTSIDE `ComfyUI-Shared/input` inside `isolatedFrozenDir` and are read-only!
    const frozenMaskAbs = path.join(isolatedFrozenDir, '_frozen_masks', `${smallShaHex}.png`);
    expect(isPathInsideRoot(inputDir, frozenMaskAbs)).toBe(false);
    const frozenOnDisk = await readFile(frozenMaskAbs);
    expect(frozenOnDisk.equals(smallMaskPng)).toBe(true);
    await expect(writeFile(frozenMaskAbs, largeMaskPng)).rejects.toThrow();
    expect(uploadedExternalImages).toEqual([expectedFrozenRel, expectedFrozenSubjectRel]);

    // 9. R1-07 P0 (Renamed external upload receipt binding + missing/unsafe receipt fail-closed):
    //    9a) `ComfyClient.uploadInputImage` MUST NEVER fabricate local `safeName` when receipt omits `name`/`subfolder`
    //        or returns non-`input` type / path traversal!
    for (const invalidReceipt of [
      {},
      { subfolder: '_frozen_masks', type: 'input' },
      { name: 'valid.png', type: 'input' },
      { name: 'valid.png', subfolder: '', type: 'temp' },
      { name: '../escape.png', subfolder: '', type: 'input' },
      { name: 'valid.png', subfolder: 'a/../b', type: 'input' },
    ]) {
      expect(() => validateUploadedInputImageReceipt(invalidReceipt)).toThrow();
      const strictClient = new ComfyClient({
        getBaseUrl: () => 'http://127.0.0.1:8188',
        fetchImpl: (async () =>
          new Response(JSON.stringify(invalidReceipt), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      });
      await expect(
        strictClient.uploadInputImage({
          filename: 'local_fallback_trap.png',
          subfolder: '_frozen_masks',
          bytes: smallMaskPng,
          overwrite: false,
        }),
      ).rejects.toThrow();
    }

    //    9b) External backend renames colliding uploads (`overwrite=false`) -> `QueueScheduler` MUST bind
    //        `LoadImage` & `LoadImageMask` in the submitted `ComfyPromptGraph` to the ACTUAL returned locations!
    const renamedSubmission: { prompt: ComfyPromptGraph | null } = { prompt: null };
    let resolveRenamedSubmitted!: () => void;
    const renamedSubmittedDone = new Promise<void>((r) => {
      resolveRenamedSubmitted = r;
    });
    let uploadCallSeq = 0;
    const renamingClient = {
      async probeReady() {
        return true;
      },
      async uploadInputImage(params: { filename: string; subfolder?: string; overwrite?: boolean }) {
        expect(params.overwrite).toBe(false);
        uploadCallSeq += 1;
        if (uploadCallSeq === 1) {
          return {
            name: 'server_mask_collision_0001.png',
            subfolder: 'external_masks_bucket',
            type: 'input',
          };
        }
        return {
          name: 'server_subject_collision_0001.png',
          subfolder: '',
          type: 'input',
        };
      },
      async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
        setTimeout(() => {
          params.onEvent({ kind: 'execution_success', promptId: renamedPromptId });
        }, 5);
        return {
          clientId: params.clientId,
          wsUrl: 'ws://mock',
          isOpen: true,
          close() {},
        };
      },
      async submitPrompt(params: { prompt: ComfyPromptGraph; promptId?: string }) {
        renamedPromptId = params.promptId ?? 'p_renamed';
        renamedSubmission.prompt = params.prompt;
        resolveRenamedSubmitted();
        return { promptId: renamedPromptId, number: 1, nodeErrors: {} };
      },
      async getHistory() {
        return null;
      },
      async freeMemory() {},
    } as unknown as ComfyClient;
    let renamedPromptId = 'p_renamed';

    const pmRenamed = new ProcessManager({
      settings: schedSettings,
      probeReady: async () => true,
      runtimeTempDir: path.join(tmpRoot, 'pm-renamed-temp'),
    });
    const wdRenamed = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    const schedRenamed = new QueueScheduler({
      settings: schedSettings,
      comfyClient: renamingClient,
      processManager: pmRenamed,
      watchdog: wdRenamed,
      getActiveInputDir: () => inputDir,
      getActiveFrozenInputDir: () => isolatedFrozenDir,
    });
    cleanupTasks.push(async () => {
      wdRenamed.dispose();
      await schedRenamed.dispose();
    });

    await writeFile(path.join(inputDir, 'live_mask.png'), smallMaskPng);
    await writeFile(path.join(inputDir, 'subject.png'), rgbNoAlphaPng);
    const renamedEnq = schedRenamed.submitWorkspace({
      workspace: makeInpaintWorkspace('live_mask.png'),
      userApproved: true,
    });
    expect(renamedEnq.accepted).toBe(true);
    await renamedSubmittedDone;

    const renamedMaskNode = Object.values(renamedSubmission.prompt ?? {}).find(
      (n) => n.class_type === 'LoadImageMask',
    );
    const renamedImgNode = Object.values(renamedSubmission.prompt ?? {}).find(
      (n) => n.class_type === 'LoadImage',
    );
    expect(renamedMaskNode?.inputs.image).toBe(
      'external_masks_bucket/server_mask_collision_0001.png',
    );
    expect(renamedImgNode?.inputs.image).toBe('server_subject_collision_0001.png');

    //    9c) External backend returns incomplete upload receipt -> `QueueScheduler` MUST fail closed BEFORE `submitPrompt`!
    let badReceiptSubmitCalls = 0;
    let resolveBadReceiptJobFailed!: () => void;
    const badReceiptJobFailed = new Promise<void>((r) => {
      resolveBadReceiptJobFailed = r;
    });
    const brokenReceiptClient = {
      async probeReady() {
        return true;
      },
      async uploadInputImage() {
        return { name: '', subfolder: '_frozen_masks', type: 'input' };
      },
      async submitPrompt() {
        badReceiptSubmitCalls += 1;
        return { promptId: 'never', number: 1, nodeErrors: {} };
      },
      async freeMemory() {},
    } as unknown as ComfyClient;

    const pmBadReceipt = new ProcessManager({
      settings: schedSettings,
      probeReady: async () => true,
      runtimeTempDir: path.join(tmpRoot, 'pm-bad-receipt-temp'),
    });
    const wdBadReceipt = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    const schedBadReceipt = new QueueScheduler({
      settings: schedSettings,
      comfyClient: brokenReceiptClient,
      processManager: pmBadReceipt,
      watchdog: wdBadReceipt,
      getActiveInputDir: () => inputDir,
      getActiveFrozenInputDir: () => isolatedFrozenDir,
      onJobUpdated: (job) => {
        if (job.status === 'failed') resolveBadReceiptJobFailed();
      },
    });
    cleanupTasks.push(async () => {
      wdBadReceipt.dispose();
      await schedBadReceipt.dispose();
    });

    const badEnq = schedBadReceipt.submitWorkspace({
      workspace: makeInpaintWorkspace('live_mask.png'),
      userApproved: true,
    });
    expect(badEnq.accepted).toBe(true);
    await badReceiptJobFailed;
    expect(badReceiptSubmitCalls).toBe(0);
    expect(
      schedBadReceipt.getJob(badEnq.accepted ? badEnq.job.jobId : '')?.status,
    ).toBe('failed');

    //    9d) R1-07 P0 (R1-V5): Non-relative, drive-prefixed, UNC, backslash, trailing-dot, whitespace-padded,
    //        and ComfyUI `[output]`/`[temp]` annotated receipts MUST be rejected BEFORE any path rewriting!
    for (const nonRelativeReceipt of [
      { name: 'live_mask.png', subfolder: '/existing_old_bucket', type: 'input' },
      { name: 'live_mask.png', subfolder: '\\existing_old_bucket', type: 'input' },
      { name: 'live_mask.png', subfolder: '\\\\fileserver\\share\\masks', type: 'input' },
      { name: 'live_mask.png', subfolder: '//fileserver/share/masks', type: 'input' },
      { name: 'live_mask.png', subfolder: 'C:/ComfyUI/input', type: 'input' },
      { name: 'live_mask.png', subfolder: 'C:\\ComfyUI\\input', type: 'input' },
      { name: 'live_mask.png', subfolder: 'E:relative_drive_bucket', type: 'input' },
      { name: 'C:drive_leaf.png', subfolder: '', type: 'input' },
      { name: 'stream.png:$DATA', subfolder: '', type: 'input' },
      { name: 'live_mask.png', subfolder: 'bucket\\backslash', type: 'input' },
      { name: 'live_mask.png', subfolder: 'bucket/trailing/', type: 'input' },
      { name: 'live_mask.png', subfolder: 'bucket//double', type: 'input' },
      { name: ' live_mask.png', subfolder: '', type: 'input' },
      { name: 'live_mask.png', subfolder: ' padded_bucket', type: 'input' },
      { name: 'trailing_dot.png.', subfolder: '', type: 'input' },
      { name: 'CON.png', subfolder: '', type: 'input' },
      { name: 'CON .png', subfolder: '', type: 'input' },
      { name: 'COM0.png', subfolder: '', type: 'input' },
      { name: 'LPT0.png', subfolder: '', type: 'input' },
      { name: 'COM\u00b9.png', subfolder: '', type: 'input' },
      { name: 'com\u00b2.png', subfolder: '', type: 'input' },
      { name: 'COM\u00b3.txt', subfolder: '', type: 'input' },
      { name: 'LPT\u00b9', subfolder: '', type: 'input' },
      { name: 'LPT\u00b2.png', subfolder: '', type: 'input' },
      { name: 'lpt\u00b3.tar.gz', subfolder: '', type: 'input' },
      { name: 'LPT\u00b9 .png', subfolder: '', type: 'input' },
      { name: 'CONIN$.png', subfolder: '', type: 'input' },
      { name: 'CONOUT$.png', subfolder: '', type: 'input' },
      { name: 'CLOCK$.png', subfolder: '', type: 'input' },
      { name: 'live_mask.png', subfolder: 'COM\u00b9/masks', type: 'input' },
      { name: 'live_mask.png', subfolder: 'masks/LPT\u00b2', type: 'input' },
      { name: 'live_mask.png', subfolder: 'masks/AUX.bucket', type: 'input' },
      { name: 'mask?.png', subfolder: '', type: 'input' },
      { name: 'mask*.png', subfolder: '', type: 'input' },
      { name: 'sneaky.png [output]', subfolder: '', type: 'input' },
      { name: 'live_mask.png', subfolder: '', type: ' input ' },
    ]) {
      expect(() => validateUploadedInputImageReceipt(nonRelativeReceipt)).toThrow();
    }

    let rewrittenReceiptSubmitCalls = 0;
    let rewrittenReceiptIdx = 0;
    const rewrittenReceipts = [
      { name: 'live_mask.png', subfolder: '/existing_old_bucket', type: 'input' },
      { name: 'live_mask.png', subfolder: 'C:/existing_old_bucket', type: 'input' },
      { name: 'COM\u00b9.png', subfolder: '', type: 'input' },
      { name: 'live_mask.png', subfolder: 'LPT\u00b2', type: 'input' },
    ];
    for (const badServerReceipt of rewrittenReceipts) {
      rewrittenReceiptIdx += 1;
      let resolveFailed!: () => void;
      const jobFailedDone = new Promise<void>((r) => {
        resolveFailed = r;
      });
      const nonRelClient = {
        async probeReady() {
          return true;
        },
        async uploadInputImage() {
          return badServerReceipt;
        },
        async submitPrompt() {
          rewrittenReceiptSubmitCalls += 1;
          return { promptId: 'never', number: 1, nodeErrors: {} };
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const pmNonRel = new ProcessManager({
        settings: schedSettings,
        probeReady: async () => true,
        runtimeTempDir: path.join(tmpRoot, `pm-nonrel-${rewrittenReceiptIdx}`),
      });
      const wdNonRel = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({
          baseUrl: 'http://127.0.0.1:8188',
          recoveredInMs: 1,
          generation: 2,
        }),
      });
      const schedNonRel = new QueueScheduler({
        settings: schedSettings,
        comfyClient: nonRelClient,
        processManager: pmNonRel,
        watchdog: wdNonRel,
        getActiveInputDir: () => inputDir,
        getActiveFrozenInputDir: () => isolatedFrozenDir,
        onJobUpdated: (job) => {
          if (job.status === 'failed') resolveFailed();
        },
      });
      cleanupTasks.push(async () => {
        wdNonRel.dispose();
        await schedNonRel.dispose();
      });

      const nonRelEnq = schedNonRel.submitWorkspace({
        workspace: makeInpaintWorkspace('live_mask.png'),
        userApproved: true,
      });
      expect(nonRelEnq.accepted).toBe(true);
      await jobFailedDone;
      expect(
        schedNonRel.getJob(nonRelEnq.accepted ? nonRelEnq.job.jobId : '')?.status,
      ).toBe('failed');
    }
    expect(rewrittenReceiptSubmitCalls).toBe(0);
  });
});
