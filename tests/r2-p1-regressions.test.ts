import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validatePipInstallPlanJson } from '../src/host/custom-node-manager.js';
import { extractZipBufferSafe } from '../src/host/bootstrap-provisioner.js';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import {
  BootstrapProvisioner,
  ComfyClient,
  CustomNodeManager,
  inspectGgufHeaderBuffer,
  PresetLibrary,
  ProcessManager,
  QueueScheduler,
  SilentDeadlockWatchdog,
  type ComfyWsMessageEvent,
} from '../src/host/index.js';
import * as hostPlugin from '../src/host/index.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';
import {
  compileWorkspaceAst,
  inspectAndSanitizeWildWorkflow,
  validateComfyPromptGuardrails,
} from '../src/compiler/index.js';
import {
  BLOCK_CATALOG,
  buildPresetWorkspaceAst,
  CURATED_BASE_MODEL_PACK_MAP,
  CURATED_BASE_MODEL_PACKS,
  CURATED_CUSTOM_NODE_PACK_MAP,
  evaluatePackGpuFit,
  getRecommendedInitialPacksForGpu,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  SHARED_QWEN3VL_CLIP_ARTIFACT,
  SHARED_QWEN_IMAGE_VAE_ARTIFACT,
  type ComfyPromptGraph,
  type DetectedGpuHardwareInfo,
} from '../src/shared/index.js';
import {
  buildUncompressedZipBuffer,
  createValidGgufBuffer,
  createValidSafetensorsBuffer,
  CustomNodeSimulator,
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  encodeDeterministicPng,
  Rx9070XtSimulator,
} from '../src/simulator/index.js';
import {
  fastSyncPluginToDshProfile,
  mountPluginToDshProfile,
  PLUGIN_NAME,
  unmountPluginFromDshProfile,
} from '../scripts/dsh-profile-mount.mjs';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const DIR_LINK_TYPE: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    bodyChunks: [] as Buffer[],
    writableEnded: false,
    setHeader(key: string, value: string) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk: string | Buffer) {
      this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
      this.writableEnded = true;
    },
    text() {
      return Buffer.concat(this.bodyChunks).toString('utf8');
    },
    json<T = unknown>() {
      return JSON.parse(this.text()) as T;
    },
  };
}

function createHostHarness() {
  let registeredRoute: WebRoute | null = null;
  const tools = new Map<string, ToolDefinition>();
  const effectCleanups: Array<() => void> = [];
  const ctx = {
    webServer: {
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        return headers['x-dsh-desktop-renderer'] === 'trusted-renderer' ? undefined : 401;
      },
    },
    tools: {
      register(def: ToolDefinition) {
        tools.set(def.name, def);
        return () => {
          tools.delete(def.name);
        };
      },
    },
    effect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
    on() {
      return () => {};
    },
  } as unknown as Context;

  return {
    ctx,
    tools,
    async request(
      method: string,
      url: string,
      body?: unknown,
      extraHeaders?: IncomingHttpHeaders,
    ) {
      if (!registeredRoute) throw new Error('Route not registered');
      const emitter = new EventEmitter() as IncomingMessage;
      emitter.method = method;
      emitter.url = url;
      const isRawBinary = Buffer.isBuffer(body);
      emitter.headers = {
        'x-dsh-desktop-renderer': 'trusted-renderer',
        ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
        ...(body !== undefined && !isRawBinary ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      };
      const payload =
        body === undefined
          ? Buffer.alloc(0)
          : isRawBinary
            ? body
            : typeof body === 'string'
              ? Buffer.from(body, 'utf8')
              : Buffer.from(JSON.stringify(body), 'utf8');
      (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
        if (payload.length > 0) yield payload;
      };
      const res = createMockRes();
      await registeredRoute.handler(emitter, res as unknown as ServerResponse);
      return { res };
    },
    dispose() {
      while (effectCleanups.length > 0) {
        effectCleanups.pop()!();
      }
    },
  };
}

function createDeferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRx9070XtGpu(): DetectedGpuHardwareInfo {
  return {
    vendor: 'amd',
    modelName: 'AMD Radeon RX 9070 XT',
    vramTotalBytes: 16 * 1024 ** 3,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    canBootstrapLocal: true,
    recommendedProfile: 'rocm_rx9070xt',
    recommendedKreaVariant: 'fp8_scaled',
  };
}

describe('R2 P1 Reliability, Integrity & Guardrail Regressions (R2-11..R2-25)', () => {
  it('R2-11: binds download resume to remote entity, validates Content-Range & full length across 200, wrong range, 416, and mirror version switch', async () => {
    // Build two distinct valid safetensors payloads of IDENTICAL byte length so naive V1+V2 concatenation
    // would produce a syntactically valid header + corrupted tensor body!
    const stV1 = createValidSafetensorsBuffer({
      metadata: { ver: 'V1_AAA', format: 'pt' },
      tensorByteLength: 512,
    });
    const stV2 = createValidSafetensorsBuffer({
      metadata: { ver: 'V2_BBB', format: 'pt' },
      tensorByteLength: 512,
    });
    expect(stV1.buffer.length).toBe(stV2.buffer.length);
    const totalLen = stV1.buffer.length;

    type Mode =
      | 'mirror_swap_etag'
      | 'redirect_target_swap'
      | 'same_url_no_validator_swap'
      | 'invalid_quoted_validator'
      | 'same_url_weak_etag_swap'
      | 'valid_206_strong_etag'
      | 'wrong_content_range'
      | 'status_416'
      | 'status_200_ignore_range'
      | 'cross_mirror_primary';
    let currentMode: Mode = 'mirror_swap_etag';
    let reqCount = 0;
    let seen206Count = 0;

    const server = createServer((req, res) => {
      reqCount += 1;
      const range = req.headers.range;

      if (currentMode === 'redirect_target_swap') {
        if (req.url === '/model.safetensors') {
          res.writeHead(302, { location: reqCount === 1 ? '/old-object' : '/new-object' }).end();
          return;
        }
        res.setHeader('etag', '"resource-local-tag"');
        if (req.url === '/old-object') {
          res.setHeader('content-length', totalLen);
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
        } else if (range) {
          const start = Number(range.slice(6, -1));
          res.writeHead(206, { 'content-range': `bytes ${start}-${totalLen-1}/${totalLen}` });
          res.end(stV2.buffer.subarray(start));
        } else {
          res.end(stV2.buffer);
        }
        return;
      }

      if (currentMode === 'mirror_swap_etag') {
        if (reqCount === 1) {
          // Serve first half of V1 with ETag "v1" then abruptly drop socket!
          res.statusCode = 200;
          res.setHeader('etag', '"entity-v1"');
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        // Mirror switched to V2 ("entity-v2")!
        if (range) {
          const m = /^bytes=(\d+)-$/i.exec(range.trim());
          const start = m ? Number.parseInt(m[1]!, 10) : 0;
          const slice = stV2.buffer.subarray(start);
          res.statusCode = 206;
          res.setHeader('etag', '"entity-v2"');
          res.setHeader('content-range', `bytes ${start}-${totalLen - 1}/${totalLen}`);
          res.setHeader('content-length', String(slice.length));
          res.end(slice);
          return;
        }
        res.statusCode = 200;
        res.setHeader('etag', '"entity-v2"');
        res.setHeader('content-length', String(totalLen));
        res.end(stV2.buffer);
        return;
      }

      if (currentMode === 'same_url_no_validator_swap') {
        // R2-11: Same URL, identical length, NO ETag / Last-Modified / expectedSha256!
        // A served on req 1 (drops after 128B); B served on req 2+.
        if (reqCount === 1) {
          res.statusCode = 200;
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        if (range) {
          // If client illegally sent Range without validator, serve 206 of B (causing A+B corruption!)
          const m = /^bytes=(\d+)-$/i.exec(range.trim());
          const start = m ? Number.parseInt(m[1]!, 10) : 0;
          const slice = stV2.buffer.subarray(start);
          res.statusCode = 206;
          res.setHeader('content-range', `bytes ${start}-${totalLen - 1}/${totalLen}`);
          res.setHeader('content-length', String(slice.length));
          res.end(slice);
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-length', String(totalLen));
        res.end(stV2.buffer);
        return;
      }

      if (currentMode === 'same_url_weak_etag_swap' || currentMode === 'invalid_quoted_validator') {
        const tag = currentMode === 'invalid_quoted_validator' ? '"invalid validator"' : 'W/"weak-same"';
        // Weak ETag W/"same" MUST NOT be trusted for resume either!
        if (reqCount === 1) {
          res.statusCode = 200;
          res.setHeader('etag', tag);
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        if (range) {
          const m = /^bytes=(\d+)-$/i.exec(range.trim());
          const start = m ? Number.parseInt(m[1]!, 10) : 0;
          const slice = stV2.buffer.subarray(start);
          res.statusCode = 206;
          res.setHeader('etag', tag);
          res.setHeader('content-range', `bytes ${start}-${totalLen - 1}/${totalLen}`);
          res.setHeader('content-length', String(slice.length));
          res.end(slice);
          return;
        }
        res.statusCode = 200;
        res.setHeader('etag', tag);
        res.setHeader('content-length', String(totalLen));
        res.end(stV2.buffer);
        return;
      }

      if (currentMode === 'valid_206_strong_etag') {
        if (reqCount === 1) {
          res.statusCode = 200;
          res.setHeader('etag', '"strong-v1"');
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        if (range) {
          seen206Count += 1;
          const m = /^bytes=(\d+)-$/i.exec(range.trim());
          const start = m ? Number.parseInt(m[1]!, 10) : 0;
          const slice = stV1.buffer.subarray(start);
          res.statusCode = 206;
          res.setHeader('etag', '"strong-v1"');
          res.setHeader('content-range', `bytes ${start}-${totalLen - 1}/${totalLen}`);
          res.setHeader('content-length', String(slice.length));
          res.end(slice);
          return;
        }
        res.statusCode = 200;
        res.setHeader('etag', '"strong-v1"');
        res.setHeader('content-length', String(totalLen));
        res.end(stV1.buffer);
        return;
      }

      if (currentMode === 'cross_mirror_primary') {
        if (reqCount === 1) {
          res.statusCode = 200;
          res.setHeader('etag', '"shared-mirror-tag"');
          res.setHeader('accept-ranges', 'bytes');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 128));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        res.statusCode = 503;
        res.end('primary down');
        return;
      }

      if (currentMode === 'wrong_content_range') {
        if (reqCount === 1) {
          res.statusCode = 200;
          res.setHeader('etag', '"entity-v1"');
          res.setHeader('content-length', String(totalLen));
          res.flushHeaders();
          res.write(stV1.buffer.subarray(0, 100));
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        if (reqCount === 2 && range) {
          // Malicious/buggy proxy returns 206 starting at wrong offset 0 instead of 100!
          res.statusCode = 206;
          res.setHeader('etag', '"entity-v1"');
          res.setHeader('content-range', `bytes 0-${totalLen - 1}/${totalLen}`);
          res.setHeader('content-length', String(totalLen));
          res.end(stV1.buffer);
          return;
        }
        res.statusCode = 200;
        res.setHeader('etag', '"entity-v1"');
        res.setHeader('content-length', String(totalLen));
        res.end(stV1.buffer);
        return;
      }

      if (currentMode === 'status_416') {
        if (range) {
          res.statusCode = 416;
          res.setHeader('content-range', `bytes */${totalLen}`);
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('etag', '"entity-v1"');
        res.setHeader('content-length', String(totalLen));
        res.end(stV1.buffer);
        return;
      }

      // status_200_ignore_range: ignores Range header and returns full 200 OK
      res.statusCode = 200;
      res.setHeader('etag', '"entity-v1"');
      res.setHeader('content-length', String(totalLen));
      res.end(stV1.buffer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Secondary mirror server on a DISTINCT origin serving V2 with identical strong ETag string
    // (different origin MUST NOT share strong ETag without a trusted full SHA-256!)
    const mirror2Server = createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-$/i.exec(range.trim());
        const start = m ? Number.parseInt(m[1]!, 10) : 0;
        const slice = stV2.buffer.subarray(start);
        res.statusCode = 206;
        res.setHeader('etag', '"shared-mirror-tag"');
        res.setHeader('content-range', `bytes ${start}-${totalLen - 1}/${totalLen}`);
        res.setHeader('content-length', String(slice.length));
        res.end(slice);
        return;
      }
      res.statusCode = 200;
      res.setHeader('etag', '"shared-mirror-tag"');
      res.setHeader('content-length', String(totalLen));
      res.end(stV2.buffer);
    });
    await new Promise<void>((resolve) => mirror2Server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mirror2Server.close(() => resolve())));
    const origin2 = `http://127.0.0.1:${(mirror2Server.address() as AddressInfo).port}`;

    const tempRoot = await makeTempDir('r2-11-resume-');
    const provisioner = new BootstrapProvisioner({
      getProxyUrl: () => '',
      detectGpu: async () => createRx9070XtGpu(),
      getDefaultTargetRoot: async () => tempRoot,
      getCurrentActiveAssetRoot: () => tempRoot,
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      allowedOutboundOrigins: [origin, origin2],
      maxResumeRetriesPerFile: 4,
    });

    const invokeResumeDownload = async (
      destPath: string,
      candidateUrls: readonly string[] = [`${origin}/model.safetensors`],
    ) => {
      const fn = (
        provisioner as unknown as {
          downloadSafetensorsWithResume: (p: {
            file: {
              artifactKey: string;
              subfolder: string;
              filename: string;
              sizeBytes: number;
              domesticUrl: string;
              fallbackUrl: string;
            };
            destPath: string;
            candidateUrls: readonly string[];
            policy: { allowedOrigins: ReadonlySet<string> };
            proxyUrl: string;
            signal: AbortSignal;
            onBytesProgress: (n: number, s: number) => void;
          }) => Promise<number>;
        }
      ).downloadSafetensorsWithResume.bind(provisioner);

      return await fn({
        file: {
          artifactKey: 'checkpoints/test.safetensors',
          subfolder: 'checkpoints',
          filename: 'test.safetensors',
          sizeBytes: totalLen,
          domesticUrl: candidateUrls[0]!,
          fallbackUrl: candidateUrls[candidateUrls.length - 1]!,
        },
        destPath,
        candidateUrls,
        policy: { allowedOrigins: new Set([origin, origin2]) },
        proxyUrl: '',
        signal: new AbortController().signal,
        onBytesProgress: () => {},
      });
    };

    // (a) Same-URL, equal-length, NO-validator A -> B swap MUST discard resume and download full B byte-for-byte!
    currentMode = 'same_url_no_validator_swap';
    reqCount = 0;
    const destNoValidator = path.join(tempRoot, 'no-validator-swap.safetensors');
    await invokeResumeDownload(destNoValidator);
    expect(await readFile(destNoValidator)).toEqual(stV2.buffer);

    // (a2) Same-URL weak ETag A -> B swap MUST also discard resume and download full B byte-for-byte!
    currentMode = 'same_url_weak_etag_swap';
    reqCount = 0;
    const destWeakEtag = path.join(tempRoot, 'weak-etag-swap.safetensors');
    await invokeResumeDownload(destWeakEtag);
    expect(await readFile(destWeakEtag)).toEqual(stV2.buffer);

    currentMode = 'invalid_quoted_validator';
    reqCount = 0;
    const invalidTagDest = path.join(tempRoot, 'malformed-tag.safetensors');
    await invokeResumeDownload(invalidTagDest);
    expect(await readFile(invalidTagDest)).toEqual(stV2.buffer);

    // (b) Valid 206 resume with SAME-ORIGIN strong ETag -> resumes via 206 and equals V1
    currentMode = 'valid_206_strong_etag';
    reqCount = 0;
    seen206Count = 0;
    const destValid206 = path.join(tempRoot, 'valid-206.safetensors');
    await invokeResumeDownload(destValid206);
    expect(seen206Count).toBe(1);
    expect(await readFile(destValid206)).toEqual(stV1.buffer);

    // (c) Same-URL strong ETag changed V1 -> V2 mid-resume -> pure V2
    currentMode = 'mirror_swap_etag';
    reqCount = 0;
    const destSwap = path.join(tempRoot, 'swap.safetensors');
    await invokeResumeDownload(destSwap);
    expect(await readFile(destSwap)).toEqual(stV2.buffer);

    currentMode = 'redirect_target_swap';
    reqCount = 0;
    const redirected = path.join(tempRoot, 'redirected.safetensors');
    await invokeResumeDownload(redirected);
    expect(await readFile(redirected)).toEqual(stV2.buffer);

    // (d) Cross-mirror switch (origin1 -> origin2) without trusted full SHA-256 MUST discard resume even if ETag string matches -> pure V2!
    currentMode = 'cross_mirror_primary';
    reqCount = 0;
    const destCrossMirror = path.join(tempRoot, 'cross-mirror.safetensors');
    await invokeResumeDownload(destCrossMirror, [
      `${origin}/model.safetensors`,
      `${origin2}/model.safetensors`,
    ]);
    expect(await readFile(destCrossMirror)).toEqual(stV2.buffer);

    // (e) Server returned wrong Content-Range on 206 -> MUST discard & restart cleanly -> pure V1
    currentMode = 'wrong_content_range';
    reqCount = 0;
    const destWrongRange = path.join(tempRoot, 'wrong-range.safetensors');
    await invokeResumeDownload(destWrongRange);
    expect(await readFile(destWrongRange)).toEqual(stV1.buffer);

    // (f) Stale oversized .resume gets 416 -> MUST wipe stale .resume & re-download from 0 -> pure V1
    currentMode = 'status_416';
    reqCount = 0;
    const dest416 = path.join(tempRoot, 'stale-416.safetensors');
    await writeFile(`${dest416}.resume`, Buffer.alloc(totalLen + 500, 0xaa));
    await writeFile(
      `${dest416}.resume.meta.json`,
      JSON.stringify({ url: `${origin}/model.safetensors`, etag: '"entity-v1"', lastModified: null, finalUrl: `${origin}/model.safetensors`, totalLength: totalLen + 1000, expectedSha256: null }),
    );
    await invokeResumeDownload(dest416);
    expect(await readFile(dest416)).toEqual(stV1.buffer);

    // (g) Server ignores Range and replies 200 -> MUST overwrite from 0 -> pure V1
    currentMode = 'status_200_ignore_range';
    reqCount = 0;
    const dest200 = path.join(tempRoot, 'fallback-200.safetensors');
    await writeFile(`${dest200}.resume`, stV1.buffer.subarray(0, 64));
    await writeFile(
      `${dest200}.resume.meta.json`,
      JSON.stringify({ url: `${origin}/model.safetensors`, etag: '"entity-v1"', lastModified: null, finalUrl: `${origin}/model.safetensors`, totalLength: totalLen, expectedSha256: null }),
    );
    await invokeResumeDownload(dest200);
    expect(await readFile(dest200)).toEqual(stV1.buffer);
  });

  it('R2-12: aligns Krea 2 weights & Qwen3VL encoder upstream sources, quant, sizes, SHA-256 digests, canvas bindings, and pauses unverified recommendations', () => {
    // 1. Shared Qwen3VL 4B FP8 encoder MUST point to real Qwen3VL 4B (NOT Qwen 2.5 VL 7B!) with exact verified SHA-256
    expect(SHARED_QWEN3VL_CLIP_ARTIFACT.domesticUrl).not.toContain('qwen_2.5_vl_7b');
    expect(SHARED_QWEN3VL_CLIP_ARTIFACT.fallbackUrl).not.toContain('qwen_2.5_vl_7b');
    expect(SHARED_QWEN3VL_CLIP_ARTIFACT.domesticUrl).toContain('qwen3vl_4b_fp8_scaled.safetensors');
    expect(SHARED_QWEN3VL_CLIP_ARTIFACT.fallbackUrl).toContain('qwen3vl_4b_fp8_scaled.safetensors');
    expect(SHARED_QWEN3VL_CLIP_ARTIFACT.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(SHARED_QWEN_IMAGE_VAE_ARTIFACT.sha256).toMatch(/^[a-f0-9]{64}$/);

    // 2. All 3 Krea 2 Turbo packs MUST point to authentic Krea-2-Turbo weights (NEVER FLUX.1-dev or FLUX.1-Krea-dev!)
    const kreaPackIds = ['krea2_turbo_fp8', 'krea2_turbo_nvfp4', 'krea2_turbo_gguf_q4km'] as const;
    for (const id of kreaPackIds) {
      const pack = CURATED_BASE_MODEL_PACK_MAP[id];
      const unetFile = pack.files.find((f) => f.subfolder === 'unet')!;
      expect(unetFile, `${id} missing unet artifact`).toBeDefined();
      expect(unetFile.domesticUrl).not.toMatch(/FLUX\.1-(dev|Krea-dev)/i);
      expect(unetFile.fallbackUrl).not.toMatch(/FLUX\.1-(dev|Krea-dev)/i);
      expect(unetFile.domesticUrl).toMatch(/krea[-_]?2/i);
      expect(unetFile.fallbackUrl).toMatch(/krea[-_]?2/i);
      expect(unetFile.sha256, `${id} must pin verified SHA-256`).toMatch(/^[a-f0-9]{64}$/);

      // Canvas binding consistency with pack files & pre-scaled quantization
      expect(pack.canvasBinding?.arch).toBe('krea2');
      expect(pack.canvasBinding?.unetName).toBe(unetFile.filename);
      expect(pack.canvasBinding?.clipName).toBe(SHARED_QWEN3VL_CLIP_ARTIFACT.filename);
      expect(pack.canvasBinding?.vaeName).toBe(SHARED_QWEN_IMAGE_VAE_ARTIFACT.filename);
      expect(pack.canvasBinding?.weightDtype).toBe('default');
    }

    // 3. Unverified Krea-2 ControlNet entry (pointing to FLUX.1-dev ControlNet) MUST pause recommendations
    const unverifiedCn = CURATED_BASE_MODEL_PACK_MAP.controlnet_union_krea_flux_fp8 as {
      recommendationPaused?: boolean;
      sourceVerificationStatus?: string;
    };
    expect(unverifiedCn.recommendationPaused).toBe(true);
    expect(unverifiedCn.sourceVerificationStatus).toBe('unverified_paused');

    const gpu16 = createRx9070XtGpu();
    const pausedFit = evaluatePackGpuFit(CURATED_BASE_MODEL_PACK_MAP.controlnet_union_krea_flux_fp8, gpu16);
    expect(pausedFit.defaultRecommended).toBe(false);
    expect(pausedFit.fitBadgeKind).not.toBe('recommended_best');
    expect(pausedFit.fitBadgeKind).not.toBe('smooth_fit');
    expect(getRecommendedInitialPacksForGpu(gpu16)).not.toContain('controlnet_union_krea_flux_fp8');

    // Catalog-wide invariant: no paused/unverified pack is ever auto-recommended
    for (const pack of CURATED_BASE_MODEL_PACKS) {
      const p = pack as { recommendationPaused?: boolean };
      if (p.recommendationPaused) {
        expect(evaluatePackGpuFit(pack, gpu16).defaultRecommended).toBe(false);
        expect(getRecommendedInitialPacksForGpu(gpu16)).not.toContain(pack.packId);
      }
    }
  });

  it('R2-13: blocks both UnetLoaderGGUF and CLIPLoaderGGUF when file is missing, backend-only unverified, or behind outbound junction (including HTTP verify-gguf)', async () => {
    const tempRoot = await makeTempDir('r2-13-gguf-verify-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const outsideDir = path.join(tempRoot, 'outside-gguf');
    await mkdir(path.join(sharedDir, 'models'), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const validGguf = createValidGgufBuffer({ modelName: 'escaped-gguf' });
    await writeFile(path.join(outsideDir, 'escaped_unet.gguf'), validGguf);
    await writeFile(path.join(outsideDir, 'escaped_clip.gguf'), validGguf);

    const runGgufJob = async (
      sharedPath: string,
      opts: { readonly unetName?: string; readonly clipName?: string },
    ) => {
      let submitCalls = 0;
      const done = createDeferred<void>();
      const mockClient = {
        async probeReady() {
          return true;
        },
        async getObjectInfo() {
          // Backend claims both files exist in its OWN search path even though Host cannot verify them!
          return {
            UnetLoaderGGUF: { input: { required: { unet_name: [[opts.unetName ?? 'backend_only_unet.gguf']] } } },
            CLIPLoaderGGUF: { input: { required: { clip_name: [[opts.clipName ?? 'backend_only_clip.gguf']] } } },
          };
        },
        async connectWs(p: { clientId: string }) {
          return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt() {
          submitCalls += 1;
          done.resolve();
          return { promptId: 'should_never_submit', number: 1, nodeErrors: {} };
        },
        async getHistory() {
          return null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const settings = {
        simulatorMode: 'disabled' as const,
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
        comfySharedDir: sharedPath,
        pythonExecPath: '',
        hardwareProfile: 'rocm_rx9070xt' as const,
        configuredHardwareProfile: 'rocm_rx9070xt' as const,
        defaultGateMode: 'review_first' as const,
        defaultTier: 'balanced_864p' as const,
        autoPurgeAfterJob: false,
        autoPurgeIdleMs: 60_000,
        idlePurgeMinutes: 10,
        watchdogTimeoutMinutes: 10,
        belowNormalPriority: false,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
        cloudTrainerBaseUrl: '',
        cloudTrainerApiKey: '',
      };
      const pm = new ProcessManager({
        settings,
        probeReady: async () => true,
        runtimeTempDir: path.join(tempRoot, 'pm-rt'),
      });
      const wd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const sched = new QueueScheduler({
        settings,
        comfyClient: mockClient,
        processManager: pm,
        watchdog: wd,
        onJobUpdated: (job) => {
          if (job.status === 'failed' || job.status === 'succeeded') {
            done.resolve();
          }
        },
      });
      cleanups.push(async () => {
        wd.dispose();
        await sched.dispose();
      });

      const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
      const model1 = base.blocks.model_1!;
      const ws = {
        ...base,
        blocks: {
          ...base.blocks,
          model_1: {
            ...model1,
            params: {
              ...model1.params,
              ...(opts.unetName ? { unetName: opts.unetName } : {}),
              ...(opts.clipName ? { clipName: opts.clipName } : {}),
            },
          },
        },
      };
      // Compile with comfyui_gguf enabled by passing pre-validated workspace or injecting custom node via settings
      const sub = sched.submitWorkspace({
        workspace: ws,
        userApproved: true,
        installedCustomNodeIds: ['comfyui_gguf'],
      } as Parameters<QueueScheduler['submitWorkspace']>[0]);
      // Note: if QueueScheduler doesn't forward installedCustomNodeIds, test directly via verifyPromptGgufAssetsOnDisk too
      if (sub.accepted) {
        await done.promise;
        return { submitCalls, status: sched.getJob(sub.job.jobId)?.status };
      }
      return { submitCalls, status: 'blocked_at_submit' };
    };

    // 1. Backend-only / missing UnetLoaderGGUF & CLIPLoaderGGUF -> 0 submissions
    const missingUnet = await runGgufJob(sharedDir, { unetName: 'backend_only_unet.gguf' });
    expect(missingUnet.submitCalls).toBe(0);
    expect(missingUnet.status).not.toBe('succeeded');

    const missingClip = await runGgufJob(sharedDir, { clipName: 'backend_only_clip.gguf' });
    expect(missingClip.submitCalls).toBe(0);
    expect(missingClip.status).not.toBe('succeeded');

    // Direct verifyPromptGgufAssetsOnDisk checks for BOTH loader types when missing AND when behind outbound junction
    const { verifyPromptGgufAssetsOnDisk } = await import('../src/host/queue-scheduler.js');
    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'backend_only_unet.gguf' } } },
        sharedDir,
      ),
    ).rejects.toThrow(/缺失|无法核验|不存在|阻断/i);
    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'CLIPLoaderGGUF', inputs: { clip_name: 'backend_only_clip.gguf' } } },
        sharedDir,
      ),
    ).rejects.toThrow(/缺失|无法核验|不存在|阻断/i);

    // 2. Outbound junctions on models/unet and models/clip MUST be rejected by BOTH QueueScheduler AND HTTP /api/models/verify-gguf
    await symlink(outsideDir, path.join(sharedDir, 'models', 'unet'), DIR_LINK_TYPE);
    await symlink(outsideDir, path.join(sharedDir, 'models', 'clip'), DIR_LINK_TYPE);

    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'escaped_unet.gguf' } } },
        sharedDir,
      ),
    ).rejects.toThrow(/边界|联接|符号链接|junction|symlink/i);
    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'CLIPLoaderGGUF', inputs: { clip_name: 'escaped_clip.gguf' } } },
        sharedDir,
      ),
    ).rejects.toThrow(/边界|联接|符号链接|junction|symlink/i);

    const harness = createHostHarness();
    cleanups.push(() => harness.dispose());
    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedDir,
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
      },
      { runtimeTempDir: path.join(tempRoot, 'http-rt') },
    );
    const httpVerifyRes = await harness.request('POST', '/comfy-scratch/api/models/verify-gguf', {
      filename: 'escaped_unet.gguf',
      subfolder: 'unet',
    });
    expect(httpVerifyRes.res.statusCode).toBe(403);

    // 3. R2-13 Verbatim Name Identity: pairs that old sanitizer collapsed MUST verify the exact submitted object (or reject with 0 submits)!
    const sharedVerbatim = path.join(tempRoot, 'ComfyUI-Shared-Verbatim');
    const unetDir = path.join(sharedVerbatim, 'models', 'unet');
    const clipDir = path.join(sharedVerbatim, 'models', 'clip');
    await mkdir(unetDir, { recursive: true });
    await mkdir(clipDir, { recursive: true });

    const corruptPayload = Buffer.from('PK\x03\x04NOT_A_GGUF_MALICIOUS_PAYLOAD', 'utf8');
    // Pair A (UNet): old sanitizer collapsed 'krea2__q4.gguf' & 'krea2 q4.gguf' -> 'krea2_q4.gguf'!
    await writeFile(path.join(unetDir, 'krea2_q4.gguf'), validGguf);
    await writeFile(path.join(unetDir, 'krea2__q4.gguf'), corruptPayload);
    await writeFile(path.join(unetDir, 'krea2 q4.gguf'), corruptPayload);

    // Pair B (CLIP): old sanitizer collapsed 'qwen3__q4.gguf' & 'qwen3+q4.gguf' -> 'qwen3_q4.gguf'!
    await writeFile(path.join(clipDir, 'qwen3_q4.gguf'), validGguf);
    await writeFile(path.join(clipDir, 'qwen3__q4.gguf'), corruptPayload);
    await writeFile(path.join(clipDir, 'qwen3+q4.gguf'), corruptPayload);

    const runRealSubmitGguf = async (opts: { readonly unetName?: string; readonly clipName?: string }) => {
      let submitCalls = 0;
      let submittedPrompt: ComfyPromptGraph | null = null;
      const done = createDeferred<void>();
      let wsOnEvent: ((ev: ComfyWsMessageEvent) => void) | null = null;
      const mockClient = {
        async probeReady() { return true; },
        async getObjectInfo() { return {}; },
        async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          wsOnEvent = p.onEvent;
          return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(p: { prompt: ComfyPromptGraph; promptId?: string }) {
          submitCalls += 1;
          submittedPrompt = p.prompt;
          const pid = p.promptId ?? `gguf-pid-${submitCalls}`;
          setTimeout(() => wsOnEvent?.({ kind: 'execution_success', promptId: pid }), 5);
          return { promptId: pid, number: submitCalls, nodeErrors: {} };
        },
        async getHistory() { return null; },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const settings = {
        simulatorMode: 'disabled' as const,
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: path.join(tempRoot, 'ComfyUI-V'),
        comfySharedDir: sharedVerbatim,
        pythonExecPath: '',
        hardwareProfile: 'rocm_rx9070xt' as const,
        configuredHardwareProfile: 'rocm_rx9070xt' as const,
        defaultGateMode: 'review_first' as const,
        defaultTier: 'balanced_864p' as const,
        autoPurgeAfterJob: false,
        autoPurgeIdleMs: 60_000,
        idlePurgeMinutes: 10,
        watchdogTimeoutMinutes: 10,
        belowNormalPriority: false,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
        cloudTrainerBaseUrl: '',
        cloudTrainerApiKey: '',
      };
      const pm = new ProcessManager({
        settings,
        probeReady: async () => true,
        runtimeTempDir: path.join(tempRoot, 'pm-verbatim'),
      });
      const wd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const sched = new QueueScheduler({
        settings,
        comfyClient: mockClient,
        processManager: pm,
        watchdog: wd,
        onJobUpdated: (job) => {
          if (job.status === 'failed' || job.status === 'succeeded') done.resolve();
        },
      });
      cleanups.push(async () => {
        wd.dispose();
        await sched.dispose();
      });

      const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
      const model1 = base.blocks.model_1!;
      const ws = {
        ...base,
        blocks: {
          ...base.blocks,
          model_1: {
            ...model1,
            params: {
              ...model1.params,
              ...(opts.unetName !== undefined ? { unetName: opts.unetName } : {}),
              ...(opts.clipName !== undefined ? { clipName: opts.clipName } : {}),
            },
          },
        },
      };
      const sub = sched.submitWorkspace({ workspace: ws, userApproved: true });
      if (!sub.accepted) return { submitCalls, status: 'blocked_at_submit', submittedPrompt };
      await done.promise;
      return {
        submitCalls,
        status: sched.getJob(sub.job.jobId)?.status ?? 'unknown',
        submittedPrompt,
      };
    };

    // Corrupt double-underscore UNet & CLIP MUST NOT pass by verifying single-underscore sibling -> 0 submits!
    for (const names of [{ unetName: ' krea2_q4.gguf' }, { clipName: 'qwen3_q4.gguf ' }]) {
      expect((await runRealSubmitGguf(names)).submitCalls).toBe(0);
    }

    const badUnetDouble = await runRealSubmitGguf({ unetName: 'krea2__q4.gguf' });
    expect(badUnetDouble.submitCalls).toBe(0);
    expect(badUnetDouble.status).toBe('failed');

    const badClipDouble = await runRealSubmitGguf({ clipName: 'qwen3__q4.gguf' });
    expect(badClipDouble.submitCalls).toBe(0);
    expect(badClipDouble.status).toBe('failed');

    // Unsupported raw names with space / '+' MUST be rejected verbatim (NEVER collapsed to '_' sibling!) -> 0 submits!
    const badUnetSpace = await runRealSubmitGguf({ unetName: 'krea2 q4.gguf' });
    expect(badUnetSpace.submitCalls).toBe(0);
    expect(badUnetSpace.status).not.toBe('succeeded');

    const badClipPlus = await runRealSubmitGguf({ clipName: 'qwen3+q4.gguf' });
    expect(badClipPlus.submitCalls).toBe(0);
    expect(badClipPlus.status).not.toBe('succeeded');

    // Now swap: make double-underscore files VALID and single-underscore files CORRUPT!
    // Submitting double-underscore name MUST verify & submit the exact double-underscore file!
    await writeFile(path.join(unetDir, 'krea2__q4.gguf'), validGguf);
    await writeFile(path.join(unetDir, 'krea2_q4.gguf'), corruptPayload);
    await writeFile(path.join(clipDir, 'qwen3__q4.gguf'), validGguf);
    await writeFile(path.join(clipDir, 'qwen3_q4.gguf'), corruptPayload);

    const okBothDouble = await runRealSubmitGguf({
      unetName: 'krea2__q4.gguf',
      clipName: 'qwen3__q4.gguf',
    });
    expect(okBothDouble.submitCalls).toBe(1);
    expect(okBothDouble.status).toBe('succeeded');
    const submittedNodes = Object.values(
      (okBothDouble.submittedPrompt ?? {}) as ComfyPromptGraph,
    );
    expect(submittedNodes.find((n) => n.class_type === 'UnetLoaderGGUF')?.inputs.unet_name).toBe(
      'krea2__q4.gguf',
    );
    expect(submittedNodes.find((n) => n.class_type === 'CLIPLoaderGGUF')?.inputs.clip_name).toBe(
      'qwen3__q4.gguf',
    );

    // HTTP /api/models/verify-gguf MUST also reject collapsible unsupported names instead of verifying sibling
    const harnessV = createHostHarness();
    cleanups.push(() => harnessV.dispose());
    hostPlugin.apply(
      harnessV.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedVerbatim,
        comfyInstallDir: path.join(tempRoot, 'ComfyUI-V'),
      },
      { runtimeTempDir: path.join(tempRoot, 'http-rt-v') },
    );
    const badHttpSpace = await harnessV.request('POST', '/comfy-scratch/api/models/verify-gguf', {
      filename: 'krea2 q4.gguf',
      subfolder: 'unet',
    });
    expect(badHttpSpace.res.statusCode).toBe(422);
    const badHttpPlus = await harnessV.request('POST', '/comfy-scratch/api/models/verify-gguf', {
      filename: 'qwen3+q4.gguf',
      subfolder: 'clip',
    });
    expect(badHttpPlus.res.statusCode).toBe(422);
  });

  it('R2-14: rejects GGUF tensor types without explicit block layout and catches 1-block truncation on supported types', () => {
    // 1. Unsupported GGML type within old enum upper bound (e.g., ggmlType = 19 / IQ2_S or 4 / reserved) MUST reject!
    const unsupportedTypeBuf = createValidGgufBuffer({
      ggmlType: 19,
      dims: [256, 4],
    });
    expect(() =>
      inspectGgufHeaderBuffer(unsupportedTypeBuf, unsupportedTypeBuf.length, 'unsupported.gguf'),
    ).toThrow(/不支持|布局|量化类型|unsupported/i);

    const reservedTypeBuf = createValidGgufBuffer({
      ggmlType: 4,
      dims: [256, 4],
    });
    expect(() =>
      inspectGgufHeaderBuffer(reservedTypeBuf, reservedTypeBuf.length, 'reserved.gguf'),
    ).toThrow(/不支持|布局|量化类型|unsupported/i);

    // 2. Supported Q4_K (ggmlType=12, blockElems=256, blockBytes=144), dims=[256, 4] -> exactly 4 * 144 = 576 bytes
    const validQ4k = createValidGgufBuffer({
      ggmlType: 12,
      dims: [256, 4],
    });
    const parsedOk = inspectGgufHeaderBuffer(validQ4k, validQ4k.length, 'ok_q4k.gguf');
    const exactMinSize = parsedOk.dataSectionOffset + 4 * 144;
    // Exact full size passes
    expect(inspectGgufHeaderBuffer(validQ4k, exactMinSize, 'exact_q4k.gguf').version).toBe(3);
    // Truncated by 1 block (144 bytes) MUST be rejected!
    expect(() =>
      inspectGgufHeaderBuffer(validQ4k, exactMinSize - 144, 'trunc_1block_q4k.gguf'),
    ).toThrow(/越界|截断|不完整/i);

    // 3. Supported block-quantized type with inner dim not divisible by blockElems MUST be rejected!
    const badAlignBuf = createValidGgufBuffer({
      ggmlType: 12, // blockElems = 256
      dims: [100, 4],
    });
    expect(() =>
      inspectGgufHeaderBuffer(badAlignBuf, badAlignBuf.length, 'bad_dim_align.gguf'),
    ).toThrow(/对齐|块|维度|block/i);
  });

  it('R2-15: binds Img2Img, ControlNet, and Inpaint jobs to immutable enqueue-time snapshots even when source image is replaced before execution', async () => {
    const tempRoot = await makeTempDir('r2-15-enqueue-snapshot-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const inputDir = path.join(sharedDir, 'input');
    const frozenDir = path.join(tempRoot, 'isolated-frozen');
    await mkdir(inputDir, { recursive: true });
    await mkdir(frozenDir, { recursive: true });

    const imgA = encodeDeterministicPng({ width: 32, height: 32, seed: 111, step: 1, totalSteps: 1, arch: 'krea2' });
    const imgB = encodeDeterministicPng({ width: 32, height: 32, seed: 222, step: 1, totalSteps: 1, arch: 'krea2' });
    const shaA = createHash('sha256').update(imgA).digest('hex');
    const shaB = createHash('sha256').update(imgB).digest('hex');
    expect(shaA).not.toBe(shaB);

    // Build two distinct valid RGBA PNG masks (small 10% mask A vs 15% mask B — both valid under 35% redline!)
    const { deflateSync } = await import('node:zlib');
    const makeRgbaMaskPng = (w: number, h: number, maskedRows: number): Buffer => {
      const crc32 = (buf: Uint8Array) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i += 1) {
          c ^= buf[i]!;
          for (let j = 0; j < 8; j += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const tb = Buffer.from(type, 'ascii');
        const cb = Buffer.alloc(4);
        cb.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
        return Buffer.concat([len, tb, data, cb]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6; // RGBA
      const raw = Buffer.alloc(h * (1 + w * 4));
      for (let y = 0; y < h; y += 1) {
        const rowOff = y * (1 + w * 4);
        raw[rowOff] = 0;
        const alpha = y < maskedRows ? 0 : 255; // transparent = masked in ComfyUI LoadImageMask
        for (let x = 0; x < w; x += 1) {
          const px = rowOff + 1 + x * 4;
          raw[px] = 200;
          raw[px + 1] = 120;
          raw[px + 2] = 80;
          raw[px + 3] = alpha;
        }
      }
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
      ]);
    };
    const maskA = makeRgbaMaskPng(20, 20, 2); // 10% masked
    const maskB = makeRgbaMaskPng(20, 20, 3); // 15% masked
    const maskShaA = createHash('sha256').update(maskA).digest('hex');
    const maskShaB = createHash('sha256').update(maskB).digest('hex');
    expect(maskShaA).not.toBe(maskShaB);

    const runScenario = async (kind: 'img2img' | 'controlnet' | 'inpaint') => {
      await writeFile(path.join(inputDir, 'ref.png'), imgA);
      await writeFile(path.join(inputDir, 'mask.png'), maskA);

      const blockerStarted = createDeferred<void>();
      let releaseBlocker!: () => void;
      const targetSubmitted = createDeferred<ComfyPromptGraph>();
      let activeWsOnEvent: ((ev: ComfyWsMessageEvent) => void) | null = null;
      let submitIndex = 0;

      const mockClient = {
        async probeReady() {
          return true;
        },
        async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          activeWsOnEvent = p.onEvent;
          return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(p: { prompt: ComfyPromptGraph; promptId?: string }) {
          submitIndex += 1;
          const pid = p.promptId ?? `pid_${submitIndex}`;
          if (submitIndex === 1) {
            releaseBlocker = () => {
              activeWsOnEvent?.({ kind: 'execution_success', promptId: pid });
            };
            blockerStarted.resolve();
          } else {
            targetSubmitted.resolve(p.prompt);
            setTimeout(() => {
              activeWsOnEvent?.({ kind: 'execution_success', promptId: pid });
            }, 5);
          }
          return { promptId: pid, number: submitIndex, nodeErrors: {} };
        },
        async uploadInputImage(p: { filename: string; subfolder?: string }) {
          return { name: p.filename, subfolder: p.subfolder ?? '', type: 'input' };
        },
        async getHistory() {
          return null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const settings = {
        simulatorMode: 'disabled' as const,
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
        comfySharedDir: sharedDir,
        pythonExecPath: '',
        hardwareProfile: 'rocm_rx9070xt' as const,
        configuredHardwareProfile: 'rocm_rx9070xt' as const,
        defaultGateMode: 'review_first' as const,
        defaultTier: 'balanced_864p' as const,
        autoPurgeAfterJob: false,
        autoPurgeIdleMs: 60_000,
        idlePurgeMinutes: 10,
        watchdogTimeoutMinutes: 10,
        belowNormalPriority: false,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
        cloudTrainerBaseUrl: '',
        cloudTrainerApiKey: '',
      };
      const pm = new ProcessManager({
        settings,
        probeReady: async () => true,
        runtimeTempDir: path.join(tempRoot, `pm-${kind}`),
      });
      const wd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const sched = new QueueScheduler({
        settings,
        comfyClient: mockClient,
        processManager: pm,
        watchdog: wd,
        getActiveInputDir: () => inputDir,
        getActiveFrozenInputDir: () => frozenDir,
      });
      cleanups.push(async () => {
        wd.dispose();
        await sched.dispose();
      });

      // 1. Start blocker job #1 so serial queue holds job #2 in queued state
      const blockerWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
      const res1 = sched.submitWorkspace({ workspace: blockerWs, userApproved: true });
      expect(res1.accepted).toBe(true);
      await blockerStarted.promise;

      // 2. Enqueue target job #2 while input/ref.png = imgA (and mask.png = maskA)
      const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
      let targetWs = baseWs;
      if (kind === 'img2img') {
        targetWs = {
          ...baseWs,
          blocks: {
            ...baseWs.blocks,
            prompt_pos_1: { ...baseWs.blocks.prompt_pos_1!, nextId: 'img2img_1' },
            img2img_1: {
              id: 'img2img_1',
              kind: 'image_load_img2img',
              category: 'conditioning',
              arch: 'universal',
              params: { imagePath: 'ref.png', denoise: 0.65, matchImageDimensions: true },
              inputs: {},
              nextId: 'latent_1',
            },
          },
        };
      } else if (kind === 'controlnet') {
        targetWs = {
          ...baseWs,
          blocks: {
            ...baseWs.blocks,
            prompt_pos_1: { ...baseWs.blocks.prompt_pos_1!, nextId: 'cn_1' },
            cn_1: {
              id: 'cn_1',
              kind: 'controlnet_guidance',
              category: 'conditioning',
              arch: 'universal',
              params: {
                imagePath: 'ref.png',
                controlNetName: 'controlnet-union-sdxl-promax.safetensors',
                preprocessor: 'canny_native',
                strength: 0.8,
                startPercent: 0,
                endPercent: 0.85,
                cannyLowThreshold: 0.35,
                cannyHighThreshold: 0.75,
                auxResolution: 1024,
              },
              inputs: { positive_in: 'prompt_pos_1' },
              nextId: 'latent_1',
            },
          },
        };
      } else {
        targetWs = {
          ...baseWs,
          blocks: {
            ...baseWs.blocks,
            prompt_pos_1: { ...baseWs.blocks.prompt_pos_1!, nextId: 'inpaint_1' },
            inpaint_1: {
              id: 'inpaint_1',
              kind: 'image_load_inpaint_mask',
              category: 'conditioning',
              arch: 'universal',
              params: {
                imagePath: 'ref.png',
                maskPath: 'mask.png',
                growMaskBy: 6,
                maskAreaKnown: false,
                maskAreaRatio: 0,
              },
              inputs: {},
              nextId: 'latent_1',
            },
          },
        };
      }

      const res2 = sched.submitWorkspace({ workspace: targetWs, userApproved: true });
      expect(res2.accepted, `${kind} job must be accepted at enqueue`).toBe(true);

      // 3. REPLACE input/ref.png -> imgB and input/mask.png -> maskB WHILE job #2 is waiting in queue!
      await writeFile(path.join(inputDir, 'ref.png'), imgB);
      await writeFile(path.join(inputDir, 'mask.png'), maskB);

      // 4. Release blocker job #1 so job #2 executes
      releaseBlocker();
      const submittedPrompt = await targetSubmitted.promise;

      const loadImageNodes = Object.values(submittedPrompt).filter((n) => n.class_type === 'LoadImage');
      const loadMaskNodes = Object.values(submittedPrompt).filter((n) => n.class_type === 'LoadImageMask');

      expect(loadImageNodes.length, `${kind} expected LoadImage node`).toBeGreaterThan(0);
      for (const n of loadImageNodes) {
        expect(String(n.inputs.image), `${kind} LoadImage MUST stay bound to enqueue-time Image A`).toContain(shaA);
        expect(String(n.inputs.image), `${kind} LoadImage MUST NOT rebind to Image B`).not.toContain(shaB);
      }
      if (kind === 'inpaint') {
        expect(loadMaskNodes.length).toBeGreaterThan(0);
        for (const n of loadMaskNodes) {
          expect(String(n.inputs.image), 'inpaint LoadImageMask MUST stay bound to Mask A').toContain(maskShaA);
          expect(String(n.inputs.image), 'inpaint LoadImageMask MUST NOT rebind to Mask B').not.toContain(maskShaB);
        }
      }
    };

    await runScenario('img2img');
    await runScenario('controlnet');
    await runScenario('inpaint');

    // Also test: if frozen snapshot disappears before execution, job MUST fail explicitly (never re-read mutable B!)
    await writeFile(path.join(inputDir, 'ref.png'), imgA);
    const frozenImgAPath = path.join(frozenDir, '_frozen_masks', `${shaA}.png`);
    const missingFailDone = createDeferred<void>();
    let missingSubmitCalls = 0;
    const mockClient2 = {
      async probeReady() { return true; },
      async connectWs(p: { clientId: string }) { return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} }; },
      async submitPrompt() { missingSubmitCalls += 1; return { promptId: 'bad', number: 1, nodeErrors: {} }; },
      async uploadInputImage(p: { filename: string; subfolder?: string }) { return { name: p.filename, subfolder: p.subfolder ?? '', type: 'input' }; },
      async getHistory() { return null; },
      async freeMemory() {},
    } as unknown as ComfyClient;
    const settings2 = {
      simulatorMode: 'disabled' as const,
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
      comfySharedDir: sharedDir,
      pythonExecPath: '',
      hardwareProfile: 'rocm_rx9070xt' as const,
      configuredHardwareProfile: 'rocm_rx9070xt' as const,
      defaultGateMode: 'review_first' as const,
      defaultTier: 'balanced_864p' as const,
      autoPurgeAfterJob: false,
      autoPurgeIdleMs: 60_000,
      idlePurgeMinutes: 10,
      watchdogTimeoutMinutes: 10,
      belowNormalPriority: false,
      proxyUrl: '',
      civitaiApiKey: '',
      hfToken: '',
      cloudTrainerBaseUrl: '',
      cloudTrainerApiKey: '',
    };
    const pm2 = new ProcessManager({ settings: settings2, probeReady: async () => true, runtimeTempDir: path.join(tempRoot, 'pm-miss') });
    const wd2 = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    const sched2 = new QueueScheduler({
      settings: settings2,
      comfyClient: mockClient2,
      processManager: pm2,
      watchdog: wd2,
      getActiveInputDir: () => inputDir,
      getActiveFrozenInputDir: () => frozenDir,
      onJobUpdated: (job) => {
        if (job.status === 'failed' || job.status === 'succeeded') missingFailDone.resolve();
      },
    });
    cleanups.push(async () => {
      wd2.dispose();
      await sched2.dispose();
    });
    const baseWs2 = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'review_first', tier: 'balanced_864p' });
    const img2imgWs = {
      ...baseWs2,
      blocks: {
        ...baseWs2.blocks,
        prompt_pos_1: { ...baseWs2.blocks.prompt_pos_1!, nextId: 'img2img_1' },
        img2img_1: {
          id: 'img2img_1',
          kind: 'image_load_img2img' as const,
          category: 'conditioning' as const,
          arch: 'universal' as const,
          params: { imagePath: 'ref.png', denoise: 0.65, matchImageDimensions: true },
          inputs: {},
          nextId: 'latent_1',
        },
      },
    };
    // Remove frozen snapshot synchronously right after enqueue (replace input with imgB too)
    // Pause pump via override or remove file BEFORE pump's ensureReady finishes:
    const ensureReadyOrig = pm2.ensureReady.bind(pm2);
    pm2.ensureReady = async () => {
      await writeFile(path.join(inputDir, 'ref.png'), imgB);
      if (existsSync(frozenImgAPath)) {
        await chmod(frozenImgAPath, 0o644).catch(() => {});
        await rm(frozenImgAPath, { force: true });
      }
      return await ensureReadyOrig();
    };
    const subMiss = sched2.submitWorkspace({ workspace: img2imgWs, userApproved: true });
    expect(subMiss.accepted).toBe(true);
    await missingFailDone.promise;
    expect(missingSubmitCalls).toBe(0);
    if (subMiss.accepted) {
      expect(sched2.getJob(subMiss.job.jobId)?.status).toBe('failed');
    }
  });

  it('R2-16: serializes /free with next job start and aborts auto-purge when a new job enqueues during delayed VRAM sampling', async () => {
    const tempRoot = await makeTempDir('r2-16-purge-race-');
    const backendCommands: string[] = [];
    let statsCallCount = 0;
    const statsSamplingStarted = createDeferred<void>();
    const releaseStatsSampling = createDeferred<void>();
    const job1Done = createDeferred<void>();
    const job2Done = createDeferred<void>();
    let jobCount = 0;
    let activeOnEvent: ((ev: ComfyWsMessageEvent) => void) | null = null;

    const mockClient = {
      async probeReady() {
        return true;
      },
      async getSystemStats() {
        statsCallCount += 1;
        backendCommands.push(`stats#${statsCallCount}`);
        if (statsCallCount === 1) {
          statsSamplingStarted.resolve();
          await releaseStatsSampling.promise;
        }
        return {
          system: { os: 'nt', comfyui_version: '0.42.1', pytorch_version: '2.12.0+rocm7.14.0' },
          devices: [{ name: 'RX 9070 XT', type: 'cuda', vram_total: 16 * 1024 ** 3, vram_free: 12 * 1024 ** 3 }],
        };
      },
      async freeMemory() {
        backendCommands.push('free');
      },
      async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
        activeOnEvent = p.onEvent;
        return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
      },
      async submitPrompt(p: { promptId?: string }) {
        jobCount += 1;
        const pid = p.promptId ?? `pid_${jobCount}`;
        backendCommands.push(`prompt#${jobCount}`);
        setTimeout(() => {
          activeOnEvent?.({ kind: 'execution_success', promptId: pid });
        }, 5);
        return { promptId: pid, number: jobCount, nodeErrors: {} };
      },
      async getHistory() {
        return null;
      },
    } as unknown as ComfyClient;

    const settings = {
      simulatorMode: 'disabled' as const,
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
      comfySharedDir: path.join(tempRoot, 'ComfyUI-Shared'),
      pythonExecPath: '',
      hardwareProfile: 'rocm_rx9070xt' as const,
      configuredHardwareProfile: 'rocm_rx9070xt' as const,
      defaultGateMode: 'review_first' as const,
      defaultTier: 'balanced_864p' as const,
      autoPurgeAfterJob: true,
      autoPurgeIdleMs: 15,
      idlePurgeMinutes: 1,
      watchdogTimeoutMinutes: 10,
      belowNormalPriority: false,
      proxyUrl: '',
      civitaiApiKey: '',
      hfToken: '',
      cloudTrainerBaseUrl: '',
      cloudTrainerApiKey: '',
    };
    const pm = new ProcessManager({
      settings,
      probeReady: async () => true,
      runtimeTempDir: path.join(tempRoot, 'pm-r2-16'),
    });
    const wd = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    let job1Id = '';
    let job2Id = '';
    const sched = new QueueScheduler({
      settings,
      comfyClient: mockClient,
      processManager: pm,
      watchdog: wd,
      onJobUpdated: (job) => {
        if (job.jobId === job1Id && job.status === 'succeeded') job1Done.resolve();
        if (job.jobId === job2Id && job.status === 'succeeded') job2Done.resolve();
      },
    });
    cleanups.push(async () => {
      wd.dispose();
      await sched.dispose();
    });

    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });

    // 1. Run job #1 to completion -> idle timer triggers auto-purge and blocks on delayed `getSystemStats`!
    const sub1 = sched.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 1001 });
    expect(sub1.accepted).toBe(true);
    if (!sub1.accepted) throw new Error('expected accepted');
    job1Id = sub1.job.jobId;
    await job1Done.promise;

    // Wait until auto-purge begins pre-sampling `/system_stats`
    await statsSamplingStarted.promise;

    // 2. While auto-purge is awaiting delayed VRAM sampling, enqueue job #2!
    const sub2 = sched.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 2002 });
    expect(sub2.accepted).toBe(true);
    if (!sub2.accepted) throw new Error('expected accepted');
    job2Id = sub2.job.jobId;

    // 3. Release delayed sampling and wait for job #2 to finish
    releaseStatsSampling.resolve();
    await job2Done.promise;
    // Give microtasks a moment to ensure stale purge does not fire late `/free`
    await new Promise((r) => setTimeout(r, 8));

    // Assert: NO `/free` was sent on top of or right after prompt#2 due to the stale sampling!
    const prompt2Idx = backendCommands.indexOf('prompt#2');
    expect(prompt2Idx).toBeGreaterThan(-1);
    const freeBetweenStats1AndPrompt2 = backendCommands.slice(
      backendCommands.indexOf('stats#1'),
      prompt2Idx + 1,
    );
    expect(freeBetweenStats1AndPrompt2).not.toContain('free');
    // Specifically verify no stale `/free` immediately followed prompt#2 from the pre-job2 purge
    expect(backendCommands.slice(0, prompt2Idx + 1)).toEqual(['prompt#1', 'stats#1', 'prompt#2']);

    // Subcase B: When auto-purge has ALREADY entered `/free`, enqueuing job #2 MUST wait until `/free` finishes before starting prompt#2!
    const orderB: string[] = [];
    const freeEnteredB = createDeferred<void>();
    const releaseFreeB = createDeferred<void>();
    const j1DoneB = createDeferred<void>();
    const j2DoneB = createDeferred<void>();
    let countB = 0;
    let activeEvB: ((ev: ComfyWsMessageEvent) => void) | null = null;
    const mockClientB = {
      async probeReady() { return true; },
      async getSystemStats() {
        return {
          system: { os: 'nt', comfyui_version: '0.42.1', pytorch_version: '2.12.0+rocm7.14.0' },
          devices: [{ name: 'RX 9070 XT', type: 'cuda', vram_total: 16 * 1024 ** 3, vram_free: 12 * 1024 ** 3 }],
        };
      },
      async freeMemory() {
        orderB.push('free:start');
        freeEnteredB.resolve();
        await releaseFreeB.promise;
        orderB.push('free:end');
      },
      async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
        activeEvB = p.onEvent;
        return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
      },
      async submitPrompt(p: { promptId?: string }) {
        countB += 1;
        const pid = p.promptId ?? `pidB_${countB}`;
        orderB.push(`prompt#${countB}`);
        setTimeout(() => { activeEvB?.({ kind: 'execution_success', promptId: pid }); }, 5);
        return { promptId: pid, number: countB, nodeErrors: {} };
      },
      async getHistory() { return null; },
    } as unknown as ComfyClient;
    const pmB = new ProcessManager({
      settings,
      probeReady: async () => true,
      runtimeTempDir: path.join(tempRoot, 'pm-r2-16-b'),
    });
    const wdB = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    let id1B = '';
    let id2B = '';
    const schedB = new QueueScheduler({
      settings,
      comfyClient: mockClientB,
      processManager: pmB,
      watchdog: wdB,
      onJobUpdated: (job) => {
        if (job.jobId === id1B && job.status === 'succeeded') j1DoneB.resolve();
        if (job.jobId === id2B && job.status === 'succeeded') j2DoneB.resolve();
      },
    });
    cleanups.push(async () => {
      wdB.dispose();
      await schedB.dispose();
    });

    const s1B = schedB.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 3001 });
    expect(s1B.accepted).toBe(true);
    if (!s1B.accepted) throw new Error('expected accepted');
    id1B = s1B.job.jobId;
    await j1DoneB.promise;
    await freeEnteredB.promise;

    // Enqueue job #2 WHILE auto-purge `/free` is in flight
    const s2B = schedB.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 3002 });
    expect(s2B.accepted).toBe(true);
    if (!s2B.accepted) throw new Error('expected accepted');
    id2B = s2B.job.jobId;
    await new Promise((r) => setTimeout(r, 15));
    // prompt#2 MUST NOT have started while `/free` is still running!
    expect(orderB).toEqual(['prompt#1', 'free:start']);

    releaseFreeB.resolve();
    await j2DoneB.promise;
    expect(orderB.slice(0, 4)).toEqual(['prompt#1', 'free:start', 'free:end', 'prompt#2']);

    // Subcase C (R2-16): Overlapping return-from-away & idle auto-purge triggers BEFORE first await completes
    // MUST share one single Promise -> only ONE `/free`, ZERO prompt while in flight, new job starts ONLY after completion!
    const orderC: string[] = [];
    let freeCallsC = 0;
    const statsEnteredC = createDeferred<void>();
    const releaseStatsC = createDeferred<void>();
    const freeEnteredC = createDeferred<void>();
    const releaseFreeC = createDeferred<void>();
    const j1DoneC = createDeferred<void>();
    const j2DoneC = createDeferred<void>();
    let countC = 0;
    let statsCountC = 0;
    let registeredAtFirstStats = false;
    let activeEvC: ((ev: ComfyWsMessageEvent) => void) | null = null;

    const mockClientC = {
      async probeReady() { return true; },
      async getSystemStats() {
        statsCountC += 1;
        orderC.push(`stats#${statsCountC}`);
        if (statsCountC === 1) {
          registeredAtFirstStats = (schedC as unknown as { activeAutoPurgePromise: unknown }).activeAutoPurgePromise instanceof Promise;
          statsEnteredC.resolve();
          await releaseStatsC.promise;
        }
        return {
          system: { os: 'nt', comfyui_version: '0.42.1', pytorch_version: '2.12.0+rocm7.14.0' },
          devices: [{ name: 'RX 9070 XT', type: 'cuda', vram_total: 16 * 1024 ** 3, vram_free: 12 * 1024 ** 3 }],
        };
      },
      async freeMemory() {
        freeCallsC += 1;
        orderC.push(`free#${freeCallsC}:start`);
        freeEnteredC.resolve();
        await releaseFreeC.promise;
        orderC.push(`free#${freeCallsC}:end`);
      },
      async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
        activeEvC = p.onEvent;
        return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
      },
      async submitPrompt(p: { promptId?: string }) {
        countC += 1;
        const pid = p.promptId ?? `pidC_${countC}`;
        orderC.push(`prompt#${countC}`);
        setTimeout(() => { activeEvC?.({ kind: 'execution_success', promptId: pid }); }, 5);
        return { promptId: pid, number: countC, nodeErrors: {} };
      },
      async getHistory() { return null; },
    } as unknown as ComfyClient;

    const pmC = new ProcessManager({
      settings,
      probeReady: async () => true,
      runtimeTempDir: path.join(tempRoot, 'pm-r2-16-c'),
    });
    const wdC = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
    });
    let id1C = '';
    let id2C = '';
    const schedC = new QueueScheduler({
      settings: { ...settings, autoPurgeIdleMs: 60_000 },
      comfyClient: mockClientC,
      processManager: pmC,
      watchdog: wdC,
      onJobUpdated: (job) => {
        if (job.jobId === id1C && job.status === 'succeeded') j1DoneC.resolve();
        if (job.jobId === id2C && job.status === 'succeeded') j2DoneC.resolve();
      },
    });
    cleanups.push(async () => {
      wdC.dispose();
      await schedC.dispose();
    });

    const s1C = schedC.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 4001 });
    expect(s1C.accepted).toBe(true);
    if (!s1C.accepted) throw new Error('expected accepted');
    id1C = s1C.job.jobId;
    await j1DoneC.promise;

    // Trigger TWO overlapping auto-purges (idle_timeout + return-from-away) BEFORE first await settles!
    const purgeIdlePromise = schedC.purgeNow('idle_timeout');
    await statsEnteredC.promise;
    expect(registeredAtFirstStats).toBe(true);
    // Overlapping return-from-away trigger while first purge is still awaiting its first await!
    schedC.reportUserReturn();
    const purgeReturnPromise = schedC.purgeNow('idle_queue_paused_on_return');

    // Release pre-stats -> shared purge enters single `/free`
    releaseStatsC.resolve();
    await freeEnteredC.promise;

    // Enqueue new job WHILE shared purge is in flight -> MUST NOT dispatch prompt#2 yet!
    const s2C = schedC.submitWorkspace({ workspace: ws, userApproved: true, seedOverride: 4002 });
    expect(s2C.accepted).toBe(true);
    if (!s2C.accepted) throw new Error('expected accepted');
    id2C = s2C.job.jobId;

    await new Promise((r) => setTimeout(r, 20));
    expect(freeCallsC).toBe(1);
    expect(orderC).not.toContain('prompt#2');

    // Release `/free` -> both purge promises resolve, ONLY 1 `/free` occurred, and prompt#2 starts AFTER completion!
    releaseFreeC.resolve();
    await Promise.all([purgeIdlePromise, purgeReturnPromise, j2DoneC.promise]);

    expect(freeCallsC).toBe(1);
    const freeStartIdx = orderC.indexOf('free#1:start');
    const freeEndIdx = orderC.indexOf('free#1:end');
    const prompt2IdxC = orderC.indexOf('prompt#2');
    expect(freeStartIdx).toBeGreaterThan(0);
    expect(freeEndIdx).toBeGreaterThan(freeStartIdx);
    expect(prompt2IdxC).toBeGreaterThan(freeEndIdx);
  });

  it('R2-17: enforces shared UTF-8 / decoded payload byte budget across HTTP jsonText, workflowJson, Base64, binary stream, and Agent Tool (exact vs +1 byte with Chinese, 0 parser calls on overflow)', async () => {
    const tempRoot = await makeTempDir('r2-17-wf-bounded-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    await mkdir(path.join(sharedDir, 'models', 'checkpoints'), { recursive: true });
    await mkdir(path.join(sharedDir, 'workflows'), { recursive: true });

    const SMALL_CAP = 180;
    // Construct valid ComfyUI JSON with multi-byte Chinese characters so UTF-16 `.length` < SMALL_CAP
    // while UTF-8 byteLength is EXACTLY SMALL_CAP (180B) and SMALL_CAP + 1 (181B)!
    const makeChineseWorkflowJsonWithUtf8Bytes = (targetBytes: number): { obj: Record<string, unknown>; text: string } => {
      const baseText = '电影光影中文测试_'; // 8 CJK chars (24 bytes) + '_' (1 byte) = 25 bytes, length 9
      const probeObj = { '1': { class_type: 'CLIPTextEncode', inputs: { text: baseText } } };
      const overhead = Buffer.byteLength(JSON.stringify(probeObj), 'utf8');
      const padLen = targetBytes - overhead;
      expect(padLen).toBeGreaterThan(0);
      const obj = { '1': { class_type: 'CLIPTextEncode', inputs: { text: `${baseText}${'a'.repeat(padLen)}` } } };
      const text = JSON.stringify(obj);
      expect(Buffer.byteLength(text, 'utf8')).toBe(targetBytes);
      expect(text.length).toBeLessThan(targetBytes);
      return { obj, text };
    };

    const exact = makeChineseWorkflowJsonWithUtf8Bytes(SMALL_CAP);
    const overByOne = makeChineseWorkflowJsonWithUtf8Bytes(SMALL_CAP + 1);

    await writeFile(
      path.join(sharedDir, 'models', 'checkpoints', 'huge_model.safetensors'),
      Buffer.alloc(2048, 0x41),
    );
    await writeFile(path.join(sharedDir, 'workflows', 'exact.json'), exact.text, 'utf8');
    await writeFile(path.join(sharedDir, 'workflows', 'over_by_one.json'), overByOne.text, 'utf8');

    let parserCalls = 0;
    const countingInspector: typeof inspectAndSanitizeWildWorkflow = (...args) => {
      parserCalls += 1;
      return inspectAndSanitizeWildWorkflow(...args);
    };

    const harness = createHostHarness();
    cleanups.push(() => harness.dispose());
    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedDir,
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
      },
      {
        runtimeTempDir: path.join(tempRoot, 'rt'),
        maxWorkflowImportBytes: SMALL_CAP,
        inspectWorkflow: countingInspector,
      } as Parameters<typeof hostPlugin.apply>[2],
    );

    // 1. HTTP jsonText: exact limit (even when outer JSON wrapper exceeds SMALL_CAP!) -> 200 (1 parser call); +1 byte -> 413 (0 parser calls)
    parserCalls = 0;
    const httpJsonTextOk = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: `${'wrapper_meta_'.repeat(12)}.json`,
      jsonText: exact.text,
    });
    expect(httpJsonTextOk.res.statusCode).toBe(200);
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const httpJsonTextOver = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: 'over.json',
      jsonText: overByOne.text,
    });
    expect(httpJsonTextOver.res.statusCode).toBe(413);
    expect(parserCalls).toBe(0);

    // 2. HTTP workflowJson object: exact limit -> 200 (1 parser call); +1 byte -> 413 (0 parser calls)
    parserCalls = 0;
    const httpObjOk = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: 'exact-obj.json',
      workflowJson: exact.obj,
    });
    expect(httpObjOk.res.statusCode).toBe(200);
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const httpObjOver = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: 'over-obj.json',
      workflowJson: overByOne.obj,
    });
    expect(httpObjOver.res.statusCode).toBe(413);
    expect(parserCalls).toBe(0);

    // 3. HTTP Base64 (`dataBase64`): decoded byte length exact -> 200 (1 call); +1 byte -> 413 (0 calls)
    parserCalls = 0;
    const httpB64Ok = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: 'exact-b64.json',
      dataBase64: Buffer.from(exact.text, 'utf8').toString('base64'),
    });
    expect(httpB64Ok.res.statusCode).toBe(200);
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const httpB64Over = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
      filename: 'over-b64.json',
      dataBase64: Buffer.from(overByOne.text, 'utf8').toString('base64'),
    });
    expect(httpB64Over.res.statusCode).toBe(413);
    expect(parserCalls).toBe(0);

    for (const [payload, expectedStatus, expectedCalls] of [
      [exact.text, 200, 1], [overByOne.text, 413, 0],
    ] as const) {
      parserCalls = 0;
      const result = await harness.request('POST', '/comfy-scratch/api/workflow/inspect', {
        filename: 'workflow.json',
        dataUrl: 'data:application/json;base64,' + Buffer.from(payload, 'utf8').toString('base64'),
      });
      expect(result.res.statusCode).toBe(expectedStatus);
      expect(parserCalls).toBe(expectedCalls);
    }

    // 4. HTTP binary stream: exact -> 200 (1 call); +1 byte -> 413 (0 calls)
    parserCalls = 0;
    const httpBinOk = await harness.request(
      'POST',
      '/comfy-scratch/api/workflow/inspect?filename=exact-bin.json',
      Buffer.from(exact.text, 'utf8'),
      { 'content-type': 'application/octet-stream' },
    );
    expect(httpBinOk.res.statusCode).toBe(200);
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const httpBinOver = await harness.request(
      'POST',
      '/comfy-scratch/api/workflow/inspect?filename=over-bin.json',
      Buffer.from(overByOne.text, 'utf8'),
      { 'content-type': 'application/octet-stream' },
    );
    expect(httpBinOver.res.statusCode).toBe(413);
    expect(parserCalls).toBe(0);

    // 5. Agent Tool (`comfy_workflow_import`): workflowJson & filePath exact -> ok (1 call); +1 byte & bad ext -> fail (0 calls)
    const wfTool = harness.tools.get('comfy_workflow_import')!;
    expect(wfTool).toBeDefined();

    parserCalls = 0;
    const badExtRes = (await wfTool.execute(
      { action: 'inspect', filePath: 'models/checkpoints/huge_model.safetensors' },
      { signal: new AbortController().signal },
    )) as { ok: boolean; report: unknown; summaryZh: string };
    expect(badExtRes.ok).toBe(false);
    expect(badExtRes.report).toBeNull();
    expect(badExtRes.summaryZh).toMatch(/格式|后缀|\.png|\.json|safetensors/i);
    expect(parserCalls).toBe(0);

    parserCalls = 0;
    const toolTextOk = (await wfTool.execute(
      { action: 'inspect', workflowJson: exact.text },
      { signal: new AbortController().signal },
    )) as { ok: boolean; report: unknown };
    expect(toolTextOk.ok).toBe(true);
    expect(toolTextOk.report).not.toBeNull();
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const toolTextOver = (await wfTool.execute(
      { action: 'inspect', workflowJson: overByOne.text },
      { signal: new AbortController().signal },
    )) as { ok: boolean; report: unknown; summaryZh: string };
    expect(toolTextOver.ok).toBe(false);
    expect(toolTextOver.report).toBeNull();
    expect(toolTextOver.summaryZh).toMatch(/大小|上限|超限|limit|size/i);
    expect(parserCalls).toBe(0);

    parserCalls = 0;
    const toolFileOk = (await wfTool.execute(
      { action: 'inspect', filePath: 'workflows/exact.json' },
      { signal: new AbortController().signal },
    )) as { ok: boolean; report: unknown };
    expect(toolFileOk.ok).toBe(true);
    expect(toolFileOk.report).not.toBeNull();
    expect(parserCalls).toBe(1);

    parserCalls = 0;
    const toolFileOver = (await wfTool.execute(
      { action: 'inspect', filePath: 'workflows/over_by_one.json' },
      { signal: new AbortController().signal },
    )) as { ok: boolean; report: unknown; summaryZh: string };
    expect(toolFileOver.ok).toBe(false);
    expect(toolFileOver.report).toBeNull();
    expect(toolFileOver.summaryZh).toMatch(/大小|上限|超限|limit|size/i);
    expect(parserCalls).toBe(0);
  });

  it('R2-18: updates PresetLibrary cache only after atomic disk commit succeeds across add, replace, and delete failures', async () => {
    const tempRoot = await makeTempDir('r2-18-preset-cache-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    await mkdir(sharedDir, { recursive: true });

    let failNextWrite = false;
    const { writeFileAtomicallyWithinRealRoot } = await import('../src/host/network-security.js');
    const makeLibrary = () =>
      new PresetLibrary({
        resolveSharedDir: () => sharedDir,
        persistFileAtomically: async (params: Parameters<typeof writeFileAtomicallyWithinRealRoot>[0]) => {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error('ENOSPC: simulated disk full / rename failure');
          }
          return await writeFileAtomicallyWithinRealRoot(params);
        },
      } as ConstructorParameters<typeof PresetLibrary>[0]);

    const lib = makeLibrary();
    const wsV1 = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const wsV2 = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');

    // Seed 1 committed preset
    const seeded = await lib.savePreset({ labelZh: '已落盘预设A', workspace: wsV1 });
    expect(seeded.created).toBe(true);

    // 1. ADD failure -> cache & disk must still only have '已落盘预设A'
    failNextWrite = true;
    await expect(lib.savePreset({ labelZh: '失败新增B', workspace: wsV2 })).rejects.toThrow(/ENOSPC/);
    expect(lib.getCachedList().map((p) => p.labelZh)).toEqual(['已落盘预设A']);
    expect((await lib.listPresets()).map((p) => p.labelZh)).toEqual(['已落盘预设A']);
    expect((await makeLibrary().listPresets()).map((p) => p.labelZh)).toEqual(['已落盘预设A']);

    // 2. REPLACE failure -> cache & disk must keep original summary/arch of '已落盘预设A'
    const originalSummary = seeded.preset.summaryZh;
    failNextWrite = true;
    await expect(
      lib.savePreset({
        presetId: seeded.preset.presetId,
        labelZh: '已落盘预设A',
        summaryZh: 'SHOULD_NOT_COMMIT_REPLACE',
        workspace: wsV2,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(lib.getCachedList()[0]!.summaryZh).toBe(originalSummary);
    expect((await makeLibrary().listPresets())[0]!.summaryZh).toBe(originalSummary);

    // 3. DELETE failure -> cache & disk must still retain '已落盘预设A'
    failNextWrite = true;
    await expect(lib.deletePreset(seeded.preset.presetId)).rejects.toThrow(/ENOSPC/);
    expect(lib.getCachedList().map((p) => p.labelZh)).toEqual(['已落盘预设A']);
    expect((await makeLibrary().listPresets()).map((p) => p.labelZh)).toEqual(['已落盘预设A']);

    // 4. Subsequent successful save '正常新增C' MUST NOT smuggle earlier failed add/replace/delete!
    await lib.savePreset({ labelZh: '正常新增C', workspace: wsV2 });
    const afterNextSave = await makeLibrary().listPresets();
    expect(afterNextSave.map((p) => p.labelZh)).toEqual(['已落盘预设A', '正常新增C']);
    expect(afterNextSave[0]!.summaryZh).toBe(originalSummary);
  });

  it('R2-19: recovers persistence callback after corrupt twin-profiles-state.json so newly saved profiles survive restart via atomic writes', async () => {
    const tempRoot = await makeTempDir('r2-19-corrupt-twin-');
    const rtTemp = path.join(tempRoot, 'runtime');
    const stateDir = path.join(rtTemp, 'plugin-state');
    await mkdir(stateDir, { recursive: true });

    // Seed truncated/corrupt JSON state file
    const twinStatePath = path.join(stateDir, 'twin-profiles-state.json');
    await writeFile(twinStatePath, '{"activeProfileId": "rx9070xt_16g_rocm", "customProfiles": [', 'utf8');

    // First session boots from corrupt JSON and saves a new custom GPU profile
    const harness1 = createHostHarness();
    hostPlugin.apply(
      harness1.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: path.join(tempRoot, 'shared'),
        comfyInstallDir: path.join(tempRoot, 'comfy'),
      },
      { runtimeTempDir: rtTemp },
    );

    const saveRes = await harness1.request('POST', '/comfy-scratch/api/env/twin-profiles/save', {
      labelZh: '测试恢复画像 RTX 4090 24G',
      vendor: 'nvidia',
      modelName: 'NVIDIA GeForce RTX 4090',
      vramGb: 24,
    });
    expect(saveRes.res.statusCode).toBe(200);
    const savedId = saveRes.res.json<{ created?: { profileId?: string } }>().created?.profileId;
    expect(savedId).toBeTruthy();
    harness1.dispose();

    // Restart a fresh host session from the same stateDir and verify the new profile is readable!
    const harness2 = createHostHarness();
    cleanups.push(() => harness2.dispose());
    hostPlugin.apply(
      harness2.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: path.join(tempRoot, 'shared'),
        comfyInstallDir: path.join(tempRoot, 'comfy'),
      },
      { runtimeTempDir: rtTemp },
    );

    const listRes = await harness2.request('GET', '/comfy-scratch/api/env/twin-profiles/list');
    expect(listRes.res.statusCode).toBe(200);
    const listJson = listRes.res.json<{ profiles: Array<{ profileId: string; labelZh: string }> }>();
    expect(listJson.profiles.some((p) => p.profileId === savedId)).toBe(true);
  });

  it('R2-20: rejects unapproved direct-URL requirements, blocks missing Torch version lock, and aborts when dry-run plan alters GPU Torch', async () => {
    const tempRoot = await makeTempDir('r2-20-pip-guard-');

    const serveCustomReqZip = async (requirementsTxt: string) => {
      const zipBuf = buildUncompressedZipBuffer([
        { name: 'ComfyUI-GGUF-pinned/__init__.py', content: 'NODE_CLASS_MAPPINGS = {}\n' },
        { name: 'ComfyUI-GGUF-pinned/requirements.txt', content: requirementsTxt },
      ]);
      const sha = createHash('sha256').update(zipBuf).digest('hex');
      const srv = createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/zip');
        res.setHeader('content-length', String(zipBuf.length));
        res.end(zipBuf);
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
      const port = (srv.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const fakeSim = {
        baseUrl,
        start: async () => ({ baseUrl, port }),
        stop: async () => {},
        buildUrlMap: () => ({
          comfyui_controlnet_aux: `${baseUrl}/a.zip`,
          comfyui_gguf: `${baseUrl}/gguf.zip`,
          comfyui_kjnodes: `${baseUrl}/k.zip`,
          comfyui_impact_pack: `${baseUrl}/i.zip`,
        }),
        getExpectedArchiveSha256: () => sha,
      } as unknown as CustomNodeSimulator;
      return fakeSim;
    };

    // Case 1: Unapproved PEP 508 direct URL dependency on non-protected package -> rejected with 0 pip installs
    {
      let pipCalls = 0;
      const c1Layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'c1-env'), {
        codeDir: path.join(tempRoot, 'c1'),
      });
      const sim = await serveCustomReqZip('evilhelper @ https://evil.example/evilhelper-1.0.whl\nnumpy>=1.24\n');
      const mgr = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: c1Layout.comfyCodeDir,
          customNodesDir: path.join(c1Layout.comfyCodeDir, 'custom_nodes'),
          pythonExecPath: c1Layout.pythonExecPath,
          pythonExists: true,
          detectedTorchVersion: '2.12.0+rocm7.14.0',
          proxyUrl: '',
        }),
        trustContext: c1Layout.trustContext,
        simulator: sim,
        subprocessRunner: async () => {
          pipCalls += 1;
        },
      });
      const prep = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
      await expect(
        mgr.startApprovedInstall({
          ticketId: prep.ticket!.ticketId,
          confirmationToken: prep.ticket!.confirmationToken!,
          userConfirmed: true,
        }),
      ).rejects.toThrow(/直接来源|URL|来源|requirement/i);
      expect(pipCalls).toBe(0);
    }

    for (const filename of ['test-1.0.tar.gz', 'test-1.0.zip']) {
      expect(() => validatePipInstallPlanJson({
        lockedGpuStack: { torch: '2.12.0' }, allowedIndexUrl: 'https://pypi.org/simple',
        reportJsonText: JSON.stringify({ install: [{
          metadata: { name: 'test', version: '1.0' },
          download_info: { url: 'https://pypi.org/' + filename, archive_info: { hashes: { sha256: 'a'.repeat(64) } } },
        }] }),
      })).toThrow(/制品文件名/);
    }

    // Case 2: Missing Torch version (detectedTorchVersion = null & probe empty) -> MUST abort with 0 pip installs
    {
      let pipCalls = 0;
      const c2Layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'c2-env'), {
        codeDir: path.join(tempRoot, 'c2'),
      });
      const sim = await serveCustomReqZip('gguf>=0.13.0\nnumpy>=1.24\n');
      const mgr = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: c2Layout.comfyCodeDir,
          customNodesDir: path.join(c2Layout.comfyCodeDir, 'custom_nodes'),
          pythonExecPath: c2Layout.pythonExecPath,
          pythonExists: true,
          detectedTorchVersion: null,
          proxyUrl: '',
        }),
        trustContext: c2Layout.trustContext,
        simulator: sim,
        gpuStackProbe: async () => ({}),
        subprocessRunner: async () => {
          pipCalls += 1;
        },
      } as ConstructorParameters<typeof CustomNodeManager>[0]);
      const prep = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
      await expect(
        mgr.startApprovedInstall({
          ticketId: prep.ticket!.ticketId,
          confirmationToken: prep.ticket!.confirmationToken!,
          userConfirmed: true,
        }),
      ).rejects.toThrow(/Torch|PyTorch|版本锁|无法确认/i);
      expect(pipCalls).toBe(0);
    }

    // Case 3: ONLY subprocessRunner injected (NO pipDryRunPlanRunner!) -> STILL enforces dry-run plan review & blocks Torch conflict with 0 real installs!
    {
      let dryRunCalls = 0;
      let realInstallCalls = 0;
      const c3Layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'c3-env'), {
        codeDir: path.join(tempRoot, 'c3'),
      });
      const sim = await serveCustomReqZip('some-wrapper>=1.0.0\n');
      const mgr = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: c3Layout.comfyCodeDir,
          customNodesDir: path.join(c3Layout.comfyCodeDir, 'custom_nodes'),
          pythonExecPath: c3Layout.pythonExecPath,
          pythonExists: true,
          detectedTorchVersion: '2.12.0+rocm7.14.0',
          proxyUrl: '',
        }),
        trustContext: c3Layout.trustContext,
        simulator: sim,
        subprocessRunner: async ({ args }) => {
          if (args.includes('--dry-run')) {
            expect(args).toContain('--only-binary=:all:');
            dryRunCalls += 1;
            const reportIdx = args.indexOf('--report');
            const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : '';
            await writeFile(
              reportPath,
              JSON.stringify({
                install: [
                  {
                    metadata: { name: 'some-wrapper', version: '1.0.0' },
                    download_info: {
                      url: 'https://pypi.tuna.tsinghua.edu.cn/packages/some_wrapper-1.0.0-py3-none-any.whl',
                      archive_info: { hashes: { sha256: 'a'.repeat(64) } },
                    },
                  },
                  {
                    metadata: { name: 'torch', version: '2.6.0' },
                    download_info: {
                      url: 'https://pypi.tuna.tsinghua.edu.cn/packages/torch-2.6.0-cp312.whl',
                      archive_info: { hashes: { sha256: 'b'.repeat(64) } },
                    },
                  },
                ],
              }),
              'utf8',
            );
            return;
          }
          realInstallCalls += 1;
        },
      });
      const prep = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
      await expect(
        mgr.startApprovedInstall({
          ticketId: prep.ticket!.ticketId,
          confirmationToken: prep.ticket!.confirmationToken!,
          userConfirmed: true,
        }),
      ).rejects.toThrow(/Torch|PyTorch|冲突|计划|版本/i);
      expect(dryRunCalls).toBe(1);
      expect(realInstallCalls).toBe(0);
    }

    // Case 4: Source artifact changes AFTER plan review -> digest mismatch aborts with ZERO real installs!
    {
      const wheelV1 = Buffer.from('WHEEL_V1_APPROVED_BYTES_GGUF_0_14_0', 'utf8');
      const wheelV2Tampered = Buffer.from('WHEEL_V2_TAMPERED_AFTER_PLAN_REVIEW', 'utf8');
      const shaV1 = createHash('sha256').update(wheelV1).digest('hex');
      let serveTampered = false;

      const wheelServer = createServer((req, res) => {
        if ((req.url ?? '').includes('gguf-0.14.0-py3-none-any.whl')) {
          const payload = serveTampered ? wheelV2Tampered : wheelV1;
          res.statusCode = 200;
          res.setHeader('content-type', 'application/octet-stream');
          res.setHeader('content-length', String(payload.length));
          res.end(payload);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((resolve) => wheelServer.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => wheelServer.close(() => resolve())));
      const wheelOrigin = `http://127.0.0.1:${(wheelServer.address() as AddressInfo).port}`;

      let realInstallCalls = 0;
      const c4Layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'c4-env'), {
        codeDir: path.join(tempRoot, 'c4-tamper'),
      });
      const sim = await serveCustomReqZip('gguf>=0.13.0\n');
      const mgr = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: c4Layout.comfyCodeDir,
          customNodesDir: path.join(c4Layout.comfyCodeDir, 'custom_nodes'),
          pythonExecPath: c4Layout.pythonExecPath,
          pythonExists: true,
          detectedTorchVersion: '2.12.0+rocm7.14.0',
          proxyUrl: '',
        }),
        trustContext: c4Layout.trustContext,
        simulator: sim,
        allowedOutboundOrigins: [wheelOrigin],
        pypiIndexUrl: `${wheelOrigin}/simple`,
        subprocessRunner: async ({ args }) => {
          if (args.includes('--dry-run')) {
            const reportIdx = args.indexOf('--report');
            await writeFile(
              args[reportIdx + 1]!,
              JSON.stringify({
                install: [
                  {
                    metadata: { name: 'gguf', version: '0.14.0' },
                    download_info: {
                      url: `${wheelOrigin}/packages/gguf-0.14.0-py3-none-any.whl`,
                      archive_info: { hashes: { sha256: shaV1 } },
                    },
                  },
                ],
              }),
              'utf8',
            );
            // Flip upstream wheel source AFTER plan approval!
            serveTampered = true;
            return;
          }
          realInstallCalls += 1;
        },
      } as ConstructorParameters<typeof CustomNodeManager>[0]);
      const prep = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
      await expect(
        mgr.startApprovedInstall({
          ticketId: prep.ticket!.ticketId,
          confirmationToken: prep.ticket!.confirmationToken!,
          userConfirmed: true,
        }),
      ).rejects.toThrow(/摘要|SHA-256|digest|篡改|不一致/i);
      expect(realInstallCalls).toBe(0);
    }

    // Case 5: Valid path with ONLY subprocessRunner injected -> verifies offline install args (--no-index, --no-deps, --find-links, --require-hashes) & verified local artifact digests!
    {
      const ggufWheelBytes = Buffer.from('VERIFIED_GGUF_0_14_0_WHEEL_BYTES', 'utf8');
      const numpyWheelBytes = Buffer.from('VERIFIED_NUMPY_1_26_4_WHEEL_BYTES', 'utf8');
      const ggufSha = createHash('sha256').update(ggufWheelBytes).digest('hex');
      const numpySha = createHash('sha256').update(numpyWheelBytes).digest('hex');

      const wheelServer = createServer((req, res) => {
        if ((req.url ?? '').endsWith('/gguf-0.14.0-py3-none-any.whl')) {
          res.statusCode = 200;
          res.setHeader('content-length', String(ggufWheelBytes.length));
          res.end(ggufWheelBytes);
          return;
        }
        if ((req.url ?? '').endsWith('/numpy-1.26.4-py3-none-any.whl')) {
          res.statusCode = 200;
          res.setHeader('content-length', String(numpyWheelBytes.length));
          res.end(numpyWheelBytes);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((resolve) => wheelServer.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => wheelServer.close(() => resolve())));
      const wheelOrigin = `http://127.0.0.1:${(wheelServer.address() as AddressInfo).port}`;

      const recordedCalls: Array<{
        readonly args: readonly string[];
        readonly lockFileContent: string;
        readonly findLinksDigests: Readonly<Record<string, string>>;
      }> = [];

      const c5Layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'c5-env'), {
        codeDir: path.join(tempRoot, 'c5-ok'),
      });
      const sim = await serveCustomReqZip('gguf>=0.13.0\nnumpy>=1.24.0\n');
      const mgr = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: c5Layout.comfyCodeDir,
          customNodesDir: path.join(c5Layout.comfyCodeDir, 'custom_nodes'),
          pythonExecPath: c5Layout.pythonExecPath,
          pythonExists: true,
          detectedTorchVersion: '2.12.0+rocm7.14.0',
          proxyUrl: '',
        }),
        trustContext: c5Layout.trustContext,
        simulator: sim,
        allowedOutboundOrigins: [wheelOrigin],
        pypiIndexUrl: `${wheelOrigin}/simple`,
        subprocessRunner: async ({ args }) => {
          if (args.includes('--dry-run')) {
            const reportIdx = args.indexOf('--report');
            await writeFile(
              args[reportIdx + 1]!,
              JSON.stringify({
                install: [
                  {
                    metadata: { name: 'gguf', version: '0.14.0' },
                    download_info: {
                      url: `${wheelOrigin}/packages/gguf-0.14.0-py3-none-any.whl`,
                      archive_info: { hashes: { sha256: ggufSha } },
                    },
                  },
                  {
                    metadata: { name: 'numpy', version: '1.26.4' },
                    download_info: {
                      url: `${wheelOrigin}/packages/numpy-1.26.4-py3-none-any.whl`,
                      archive_info: { hashes: { sha256: numpySha } },
                    },
                  },
                ],
              }),
              'utf8',
            );
            return;
          }
          const rIdx = args.indexOf('-r');
          const flIdx = args.indexOf('--find-links');
          const lockFileContent = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
          const findLinksDigests: Record<string, string> = {};
          if (flIdx >= 0) {
            const dir = args[flIdx + 1]!;
            for (const fname of await readdir(dir)) {
              const bytes = await readFile(path.join(dir, fname));
              findLinksDigests[fname] = createHash('sha256').update(bytes).digest('hex');
            }
          }
          recordedCalls.push({ args: [...args], lockFileContent, findLinksDigests });
        },
      } as ConstructorParameters<typeof CustomNodeManager>[0]);

      const prep = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
      const done = await mgr.startApprovedInstall({
        ticketId: prep.ticket!.ticketId,
        confirmationToken: prep.ticket!.confirmationToken!,
        userConfirmed: true,
      });
      expect(done.status).toBe('completed');
      expect(recordedCalls).toHaveLength(1);
      const realCall = recordedCalls[0]!;
      expect(realCall.args).toContain('--only-binary=:all:');
      expect(realCall.args).toContain('--no-index');
      expect(realCall.args).toContain('--no-deps');
      expect(realCall.args).toContain('--require-hashes');
      expect(realCall.args).toContain('--find-links');
      expect(realCall.args).not.toContain('-i');
      expect(realCall.args).not.toContain('--index-url');
      expect(realCall.lockFileContent).toContain(`gguf==0.14.0 --hash=sha256:${ggufSha}`);
      expect(realCall.lockFileContent).toContain(`numpy==1.26.4 --hash=sha256:${numpySha}`);
      expect(realCall.findLinksDigests).toEqual({
        'gguf-0.14.0-py3-none-any.whl': ggufSha,
        'numpy-1.26.4-py3-none-any.whl': numpySha,
      });
    }
  });

  it('R2-21: uses final compile status for sanitization and preserves active canvas when BLOCK remains in both HTTP and Tool apply paths', async () => {
    const tempRoot = await makeTempDir('r2-21-workflow-block-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    await mkdir(path.join(sharedDir, 'input'), { recursive: true });
    await mkdir(path.join(sharedDir, 'output'), { recursive: true });
    await mkdir(path.join(sharedDir, 'workflows'), { recursive: true });

    // Construct a native ScratchWorkspaceAst JSON at balanced_864p containing an expert 2nd sampler
    // (produces E_RX9070_IMPLICIT_SECOND_SAMPLER BLOCK that auto-sanitization does NOT strip!)
    const badWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'balanced_864p',
      gateMode: 'review_first',
    });
    const badAstWithUnfixedBlock = {
      ...badWs,
      workspaceId: 'ws_bad_second_sampler_r2_21',
      title: 'Bad Balanced Second Sampler',
      blocks: {
        ...badWs.blocks,
        sampler_1: {
          ...badWs.blocks.sampler_1!,
          nextId: 'sampler_expert_2',
        },
        sampler_expert_2: {
          id: 'sampler_expert_2',
          kind: 'sampler_second_pass_expert' as const,
          category: 'sampling' as const,
          arch: 'universal' as const,
          params: {
            seed: 42,
            steps: 10,
            cfg: 5.5,
            samplerName: 'euler_ancestral',
            scheduler: 'normal',
            denoise: 0.4,
          },
          inputs: {},
          nextId: 'vae_1',
        },
      },
    };

    // 1. Direct inspector check: must report compileVerifiedOk=false and NOT falsely claim auto-fixed & safe
    const directReport = inspectAndSanitizeWildWorkflow({
      kind: 'json_object',
      data: badAstWithUnfixedBlock as unknown as Record<string, unknown>,
      filename: 'bad-balanced-2nd-sampler.json',
    });
    expect(directReport.compileVerifiedOk).toBe(false);
    expect(directReport.compileDiagnostics.some((d) => d.severity === 'BLOCK')).toBe(true);
    expect(directReport.headlineZh).not.toMatch(/可安全导入/);
    expect(directReport.findings.some((f) => /未.*解决|阻断/.test(f.titleZh))).toBe(true);

    // 2. Host HTTP apply & Agent Tool apply must BOTH reject and leave original canvas untouched!
    const harness = createHostHarness();
    hostPlugin.apply(harness.ctx, {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
    });
    cleanups.push(async () => {
      harness.dispose();
    });

    const getWsBefore = (await harness.request('GET', '/comfy-scratch/api/workspace')).res;
    expect(getWsBefore.statusCode).toBe(200);
    const beforeData = getWsBefore.json<{ workspace: { workspaceId: string } }>();
    const originalWsSnapshot = JSON.stringify(beforeData.workspace);
    const origWorkspaceId = beforeData.workspace.workspaceId;

    // 2a. HTTP POST /comfy-scratch/api/workflow/inspect?apply=true
    const httpRes = (
      await harness.request('POST', '/comfy-scratch/api/workflow/inspect?apply=true', {
        workflowJson: badAstWithUnfixedBlock,
        filename: 'bad-balanced-2nd-sampler.json',
      })
    ).res;
    expect(httpRes.statusCode).toBe(422);
    const httpJson = httpRes.json<{ ok: boolean; appliedToWorkspace: boolean }>();
    expect(httpJson.ok).toBe(false);
    expect(httpJson.appliedToWorkspace).toBe(false);

    const getWsAfterHttp = (await harness.request('GET', '/comfy-scratch/api/workspace')).res;
    const afterHttpData = getWsAfterHttp.json<{ workspace: { workspaceId: string } }>();
    expect(JSON.stringify(afterHttpData.workspace)).toBe(originalWsSnapshot);
    expect(afterHttpData.workspace.workspaceId).toBe(origWorkspaceId);

    // 2b. Agent Tool comfy_workflow_import(action='apply_sanitized')
    const wfTool = harness.tools.get('comfy_workflow_import')!;
    expect(wfTool).toBeDefined();
    const toolRes = (await wfTool.execute(
      {
        action: 'apply_sanitized',
        workflowJson: JSON.stringify(badAstWithUnfixedBlock),
        filename: 'bad-balanced-2nd-sampler.json',
      },
      { signal: new AbortController().signal },
    )) as { ok: boolean; appliedToCanvas: boolean; report?: { compileVerifiedOk?: boolean } };

    expect(toolRes.ok).toBe(false);
    expect(toolRes.appliedToCanvas).toBe(false);
    expect(toolRes.report?.compileVerifiedOk).toBe(false);

    const getWsAfterTool = (await harness.request('GET', '/comfy-scratch/api/workspace')).res;
    expect(JSON.stringify(getWsAfterTool.json<{ workspace: unknown }>().workspace)).toBe(
      originalWsSnapshot,
    );
  });

  it('R2-22: threads exec.signal through env setup catalog load & preparePlan, emitting 0 tickets/SSE and propagating cancellation', async () => {
    const tempRoot = await makeTempDir('r2-22-env-abort-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    await mkdir(sharedDir, { recursive: true });

    const catalogEntered = createDeferred<void>();
    const releaseCatalog = createDeferred<DetectedGpuHardwareInfo>();
    const emittedBootstrapSse: unknown[] = [];

    const provisioner = new BootstrapProvisioner({
      detectGpu: async () => {
        catalogEntered.resolve();
        return await releaseCatalog.promise;
      },
      getDefaultTargetRoot: async () => path.join(tempRoot, 'deploy'),
      getCurrentActiveAssetRoot: () => sharedDir,
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      getProxyUrl: () => '',
      onProgress: (snap) => {
        emittedBootstrapSse.push(snap);
      },
    });

    // Wire a direct Agent Tool controller using our deferred BootstrapProvisioner (exact same envSetupTool path!)
    const sseBroadcasts: Array<{ type: string; payload: unknown }> = [];
    const mockTools = hostPlugin.createComfyAgentTools({
      settings: {
        comfySharedDir: sharedDir,
        proxyUrl: '',
        defaultTier: 'balanced_864p',
      },
      comfyClient: {} as ComfyClient,
      processManager: {} as ProcessManager,
      queueScheduler: {} as QueueScheduler,
      bootstrapProvisioner: provisioner,
      getWorkspace: () => buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      setWorkspace: (ws) => compileWorkspaceAst(ws),
      broadcastSse: (type, payload) => {
        sseBroadcasts.push({ type, payload });
      },
    });
    const envTool = mockTools.find((t) => t.name === 'comfy_env_setup')!;
    expect(envTool).toBeDefined();

    const ac = new AbortController();
    const runPromise = envTool.execute(
      {
        action: 'prepare_bootstrap',
        mode: 'models_only',
        selectedPacks: ['illustrious_xl_v20'],
      },
      { signal: ac.signal },
    );

    // Wait until getHydratedCatalog() is actively awaiting GPU/catalog load
    await catalogEntered.promise;
    // Cancel while catalog load is in flight!
    ac.abort(new Error('R2-22 user aborted during catalog load'));
    // Now release the catalog promise
    releaseCatalog.resolve(createRx9070XtGpu());

    // Cancellation MUST propagate out to executor (NOT be swallowed as { ok: false })
    await expect(runPromise).rejects.toThrow(/aborted|abort/i);
    // ZERO pending job / ticket created, ZERO SSE progress emitted!
    expect(provisioner.getActiveJob()).toBeNull();
    expect(emittedBootstrapSse.length).toBe(0);
    expect(sseBroadcasts.filter((e) => e.type === 'bootstrap_progress').length).toBe(0);
  });

  it('R2-23: pre-verifies all backup files and required SHA-256 digests before profile restore so corrupting the last file mutates zero profile files', async () => {
    const sandboxRoot = await makeTempDir('r2-23-profile-atomic-restore-');
    const fakePluginRoot = path.join(sandboxRoot, 'plugin-repo');
    await mkdir(path.join(fakePluginRoot, 'dist', 'host'), { recursive: true });
    await mkdir(path.join(fakePluginRoot, 'dist', 'client'), { recursive: true });
    await mkdir(path.join(fakePluginRoot, 'locale'), { recursive: true });
    await writeFile(path.join(fakePluginRoot, 'dist', 'host', 'index.js'), 'export default {};\n');
    await writeFile(path.join(fakePluginRoot, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
    await writeFile(path.join(fakePluginRoot, 'locale', 'zh.json'), '{}\n');
    await writeFile(path.join(fakePluginRoot, 'locale', 'en.json'), '{}\n');
    await writeFile(
      path.join(fakePluginRoot, 'cordis.patch.yml'),
      "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n",
    );
    await writeFile(path.join(fakePluginRoot, 'README.md'), '# test\n');
    await writeFile(
      path.join(fakePluginRoot, 'package.json'),
      JSON.stringify({ name: PLUGIN_NAME, version: '0.1.0', main: './dist/host/index.js' }),
    );

    const dshHome = path.join(sandboxRoot, '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    await mkdir(profileDir, { recursive: true });

    await writeFile(
      path.join(profileDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-profile-desktop',
          private: true,
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
          dependencies: {},
        },
        null,
        2,
      ) + '\n',
    );
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n# baseline lock\n');
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), '# baseline cordis\n');

    const baseOpts = {
      pluginRoot: fakePluginRoot,
      dshHome,
      profile: 'desktop',
      isDesktopRunning: async () => false,
      packRunner: async (_root: string, destDir: string) => {
        await mkdir(destDir, { recursive: true });
        const tgz = path.join(destDir, `${PLUGIN_NAME}-0.1.0.tgz`);
        await writeFile(tgz, 'mock-tgz');
        return tgz;
      },
      pnpmRunner: async (_tc: unknown, targetProfileDir: string, args: readonly string[]) => {
        const pkgFile = path.join(targetProfileDir, 'package.json');
        const pkg = JSON.parse(await readFile(pkgFile, 'utf8')) as { dependencies?: Record<string, string> };
        if (args[0] === 'add') {
          pkg.dependencies = { ...(pkg.dependencies ?? {}), [PLUGIN_NAME]: args[args.length - 1]! };
          await writeFile(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
          const modDir = path.join(targetProfileDir, 'node_modules', PLUGIN_NAME);
          await mkdir(path.join(modDir, 'dist', 'host'), { recursive: true });
          await writeFile(path.join(modDir, 'dist', 'host', 'index.js'), 'export default {};\n');
          await writeFile(path.join(modDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
          await writeFile(path.join(modDir, 'cordis.patch.yml'), '- insert: []\n');
          await writeFile(path.join(modDir, 'README.md'), '# ok\n');
        }
        return { stdout: 'ok', stderr: '' };
      },
    };

    await mountPluginToDshProfile({ ...baseOpts, mode: 'twin' });

    // Record exact live profile sentinels before restore
    const sentinelPkg = '{"name":"live-sentinel-pkg","dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}\n';
    const sentinelLock = 'lockfileVersion: "9.0"\n# live-sentinel-lock\n';
    const sentinelCordis = '# live-sentinel-cordis\n';
    await writeFile(path.join(profileDir, 'package.json'), sentinelPkg);
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), sentinelLock);
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), sentinelCordis);

    const backupDir = path.join(profileDir, '.comfy-scratch-backups', 'baseline-pre-mount');
    const origBackupCordis = await readFile(path.join(backupDir, 'cordis.patch.yml'), 'utf8');
    const manifestPath = path.join(backupDir, 'backup-manifest.json');
    const origManifestText = await readFile(manifestPath, 'utf8');

    // Subcase A: Corrupt the LAST tracked file in backup (`cordis.patch.yml`)
    await writeFile(path.join(backupDir, 'cordis.patch.yml'), '# CORRUPTED_LAST_FILE\n');
    await expect(
      unmountPluginFromDshProfile({ ...baseOpts, restoreBaselineBackup: true }),
    ).rejects.toThrow(/integrity|sha256|摘要|校验/i);

    // ALL THREE live profile files MUST remain byte-for-byte unchanged!
    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(sentinelPkg);
    expect(await readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(sentinelLock);
    expect(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe(sentinelCordis);

    // Subcase B: Restore valid backup file bytes, but strip required `sha256` from manifest for `cordis.patch.yml`
    await writeFile(path.join(backupDir, 'cordis.patch.yml'), origBackupCordis);
    const tamperedManifest = JSON.parse(origManifestText) as {
      files: Record<string, { present: boolean; sha256: string | null }>;
    };
    tamperedManifest.files['cordis.patch.yml']!.sha256 = null;
    await writeFile(manifestPath, JSON.stringify(tamperedManifest, null, 2));

    await expect(
      unmountPluginFromDshProfile({ ...baseOpts, restoreBaselineBackup: true }),
    ).rejects.toThrow(/sha256|digest|摘要|missing|invalid/i);

    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(sentinelPkg);
    expect(await readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(sentinelLock);
    expect(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe(sentinelCordis);
  });

  it('R2-24: fast-sync stages and verifies complete bundle before swapping, preserving loadable v1 package on missing file or copy failure', async () => {
    const sandboxRoot = await makeTempDir('r2-24-fast-sync-atomic-');
    const pluginRoot = path.join(sandboxRoot, 'plugin-src');
    const writeCompleteSource = async (ver: string) => {
      await mkdir(path.join(pluginRoot, 'dist', 'host'), { recursive: true });
      await mkdir(path.join(pluginRoot, 'dist', 'client'), { recursive: true });
      await mkdir(path.join(pluginRoot, 'locale'), { recursive: true });
      await writeFile(path.join(pluginRoot, 'dist', 'host', 'index.js'), `export const VERSION = '${ver}';\n`);
      await writeFile(path.join(pluginRoot, 'dist', 'host', 'index.d.ts'), `export declare const VERSION: string;\n`);
      await writeFile(path.join(pluginRoot, 'dist', 'client.js'), `window.__VER__='${ver}';\n`);
      await writeFile(path.join(pluginRoot, 'dist', 'client', 'index.d.ts'), `export {};\n`);
      await writeFile(path.join(pluginRoot, 'locale', 'zh.json'), JSON.stringify({ ver }));
      await writeFile(path.join(pluginRoot, 'locale', 'en.json'), JSON.stringify({ ver }));
      await writeFile(path.join(pluginRoot, 'cordis.patch.yml'), `- insert:\n    - id: comfy-scratch\n      version: '${ver}'\n`);
      await writeFile(path.join(pluginRoot, 'README.md'), `# ${ver}\n`);
      await writeFile(
        path.join(pluginRoot, 'package.json'),
        JSON.stringify({ name: PLUGIN_NAME, version: ver, main: './dist/host/index.js' }),
      );
    };
    await writeCompleteSource('1.0.0');

    const dshHome = path.join(sandboxRoot, '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
        dependencies: { [PLUGIN_NAME]: 'file:./.comfy-scratch-pack/pkg.tgz' },
      }),
    );
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), '# mounted\n');

    // Pre-populate installed v1 package in node_modules/dsh-plugin-comfy-scratch
    const installedDir = path.join(profileDir, 'node_modules', PLUGIN_NAME);
    const populateV1 = async () => {
      await mkdir(path.join(installedDir, 'dist', 'host'), { recursive: true });
      await mkdir(path.join(installedDir, 'locale'), { recursive: true });
      await writeFile(path.join(installedDir, 'dist', 'host', 'index.js'), `export const VERSION = '1.0.0';\n`);
      await writeFile(path.join(installedDir, 'dist', 'client.js'), `window.__VER__='1.0.0';\n`);
      await writeFile(path.join(installedDir, 'locale', 'zh.json'), JSON.stringify({ ver: '1.0.0' }));
      await writeFile(path.join(installedDir, 'locale', 'en.json'), JSON.stringify({ ver: '1.0.0' }));
      await writeFile(path.join(installedDir, 'cordis.patch.yml'), `- insert:\n    - id: comfy-scratch\n      version: '1.0.0'\n`);
      await writeFile(path.join(installedDir, 'README.md'), '# 1.0.0\n');
      await writeFile(
        path.join(installedDir, 'package.json'),
        JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', main: './dist/host/index.js' }),
      );
    };
    await populateV1();

    const assertV1Intact = async () => {
      expect(await readFile(path.join(installedDir, 'dist', 'host', 'index.js'), 'utf8')).toContain('1.0.0');
      expect(await readFile(path.join(installedDir, 'dist', 'client.js'), 'utf8')).toContain('1.0.0');
      expect(await readFile(path.join(installedDir, 'locale', 'en.json'), 'utf8')).toContain('1.0.0');
      expect(await readFile(path.join(installedDir, 'cordis.patch.yml'), 'utf8')).toContain('1.0.0');
      const pkg = JSON.parse(await readFile(path.join(installedDir, 'package.json'), 'utf8')) as {
        name: string;
        version: string;
      };
      expect(pkg.name).toBe(PLUGIN_NAME);
      expect(pkg.version).toBe('1.0.0');
    };

    const commonOpts = {
      pluginRoot,
      dshHome,
      profile: 'desktop',
      isDesktopRunning: async () => false,
    };

    // Case A: Missing required source file (`locale/en.json` deleted from v2 source) -> MUST fail & keep v1 intact!
    await writeCompleteSource('2.0.0');
    await rm(path.join(pluginRoot, 'locale', 'en.json'), { force: true });
    await expect(fastSyncPluginToDshProfile(commonOpts)).rejects.toThrow(/missing|缺失|完整|locale\/en\.json/i);
    await assertV1Intact();

    // Case B: Mid-copy I/O failure on 3rd file -> MUST fail & keep v1 intact!
    await writeCompleteSource('2.0.0');
    let copyCount = 0;
    const { copyFile } = await import('node:fs/promises');
    await expect(
      fastSyncPluginToDshProfile({
        ...commonOpts,
        copyFileImpl: async (src: string, dst: string) => {
          copyCount += 1;
          if (copyCount === 3) {
            throw new Error('EIO: simulated disk write failure mid-sync');
          }
          await copyFile(src, dst);
        },
      } as Parameters<typeof fastSyncPluginToDshProfile>[0]),
    ).rejects.toThrow(/EIO|simulated disk write failure/i);
    await assertV1Intact();

    // Case C: Complete valid v2 source -> swaps cleanly to v2
    const okRes = await fastSyncPluginToDshProfile(commonOpts);
    expect(okRes.fastSync).toBe(true);
    expect(await readFile(path.join(installedDir, 'dist', 'host', 'index.js'), 'utf8')).toContain('2.0.0');
    expect(JSON.parse(await readFile(path.join(installedDir, 'package.json'), 'utf8')).version).toBe('2.0.0');
  });

  describe('R2-25: Impact-Pack implementation and tiled decode', () => {
    const baseHighWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'high_1080p',
      gateMode: 'review_first',
    });
    const wsWithFaceDetailer = {
      ...baseHighWs,
      blocks: {
        ...baseHighWs.blocks,
        vae_1: {
          ...baseHighWs.blocks.vae_1!,
          nextId: 'face_det_1',
        },
        face_det_1: {
          id: 'face_det_1',
          kind: 'detailer_face_refine' as const,
          category: BLOCK_CATALOG.detailer_face_refine.category,
          arch: 'universal' as const,
          params: {
            engineMode: 'impact_pack_yolo',
            detectorModelName: 'bbox/face_yolov8m.pt',
            steps: 8,
            denoise: 0.35,
            featherPx: 24,
          },
          inputs: {},
          nextId: 'output_1',
        },
      },
    };

    it('compiles and validates the tiled hook', () => {
      expect(CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack.verifyNodeClasses).toContain('DetailerAdvancedOptionsHook');
      const compiled = compileWorkspaceAst(wsWithFaceDetailer, {
        installedCustomNodeIds: ['comfyui_impact_pack'],
      });
      expect(compiled.ok).toBe(true);
      expect(compiled.comfyPrompt).not.toBeNull();

      const prompt = compiled.comfyPrompt!;
      const faceEntry = Object.entries(prompt).find(([, n]) => n.class_type === 'FaceDetailer');
      expect(faceEntry).toBeDefined();
      const [faceId, faceNode] = faceEntry!;
      expect(faceNode.inputs.tiled_decode).toBe(true);
      expect(faceNode.inputs.tiled_encode).toBe(true);
      const hookNodeId = (faceNode.inputs.detailer_hook as [string, number])[0];
      const hookNode = prompt[hookNodeId];
      expect(hookNode?.class_type).toBe('DetailerAdvancedOptionsHook');
      expect(hookNode?.inputs.vae_decode_mode).toBe('tiled');
      expect(hookNode?.inputs.vae_encode_mode).toBe('tiled');
      expect(hookNode?.inputs.vae_tile_size).toBe(RX9070XT_LOCKED_VAE_TILE_SIZE);
      expect(hookNode?.inputs.vae_tile_overlap).toBe(RX9070XT_LOCKED_VAE_OVERLAP);

      const diagBadTile = validateComfyPromptGuardrails(
        {
          ...prompt,
          [hookNodeId]: {
            ...hookNode!,
            inputs: { ...hookNode!.inputs, vae_tile_size: 256, vae_tile_overlap: 48 },
          },
        },
        {
          arch: 'illustrious',
          tier: 'high_1080p',
          allowExpertSecondSampler: true,
          installedCustomNodeIds: ['comfyui_impact_pack'],
        },
      );
      expect(
        diagBadTile.some((d) => d.severity === 'BLOCK' && d.code === 'E_RX9070_VAE_TILE_UNSAFE'),
      ).toBe(true);

    });

    let tempRoot: string;
    beforeEach(async () => { tempRoot = await makeTempDir('r2-25-impact-cap-'); });
    const validObjectInfo = {
      UltralyticsDetectorProvider: { input: { required: { model_name: [['bbox/face_yolov8m.pt']] } } },
      FaceDetailer: {
        input: {
          required: { image: ['IMAGE'], model: ['MODEL'] },
          optional: { detailer_hook: ['DETAILER_HOOK'], tiled_encode: ['BOOLEAN'], tiled_decode: ['BOOLEAN'] },
        },
      },
      DetailerAdvancedOptionsHook: {
        input: {
          required: {
            return_by_cycle_step: ['BOOLEAN'],
            vae_encode_mode: [['inherit', 'disabled', 'tiled']],
            vae_decode_mode: [['inherit', 'disabled', 'tiled']],
            vae_tile_size: ['INT', { default: 512, min: 64, max: 4096 }],
            vae_tile_overlap: ['INT', { default: 64, min: 0, max: 512 }],
            return_upscaled_crops: ['BOOLEAN'],
          },
        },
      },
    };

    const unconfirmedSameNameObjectInfo = {
      UltralyticsDetectorProvider: { input: { required: { model_name: [['bbox/face_yolov8m.pt']] } } },
      // Same node class names exist, BUT DetailerAdvancedOptionsHook lacks vae_tile_size/vae_tile_overlap/tiled mode!
      FaceDetailer: {
        input: {
          required: { image: ['IMAGE'], model: ['MODEL'] },
          optional: { detailer_hook: ['DETAILER_HOOK'] },
        },
      },
      DetailerAdvancedOptionsHook: {
        input: {
          required: {
            return_by_cycle_step: ['BOOLEAN'],
            return_upscaled_crops: ['BOOLEAN'],
          },
        },
      },
    };

    it('distinguishes installation from active decode capability', async () => {
      const unverifiedInstallDir = path.join(tempRoot, 'comfy-unknown-ver');
      const unverifiedImpactDir = path.join(unverifiedInstallDir, 'custom_nodes', 'ComfyUI-Impact-Pack');
      await mkdir(unverifiedImpactDir, { recursive: true });
      await writeFile(path.join(unverifiedImpactDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {}\n', 'utf8');

      const mgrUnknownVer = new CustomNodeManager({
        getTargetEnvironment: () => ({
          simulatorMode: 'disabled',
          comfyCodeDir: unverifiedInstallDir,
          customNodesDir: path.join(unverifiedInstallDir, 'custom_nodes'),
          pythonExecPath: 'python.exe',
          pythonExists: true,
          detectedTorchVersion: '2.12.0+rocm7.14.0',
          proxyUrl: '',
        }),
        queryRuntimeObjectInfo: async () => validObjectInfo,
      });
      const listUnknown = await mgrUnknownVer.listNodes();
      expect(listUnknown.find((n) => n.nodeId === 'comfyui_impact_pack')?.state).toBe('installed_enabled');
      // Directory exists, but version is unknown -> MUST NOT be returned in verified enabled IDs!
      expect(await mgrUnknownVer.getEnabledNodeIds()).not.toContain('comfyui_impact_pack');

    });

    // Exercise the real scheduler with an isolated managed-child transport.
    const runImpactSubmitScenario = async (opts: {
      readonly name: string;
      readonly writeValidReceipt: boolean;
      readonly receiptCommitOverride?: string;
      readonly archivePath?: string;
      readonly changeAfterStart?: boolean;
      readonly objectInfoMode: 'valid' | 'unconfirmed_schema' | 'probe_throws' | 'probe_missing';
    }) => {
      const codeDir = path.join(tempRoot, `comfy-${opts.name}`);
      const impactDir = path.join(codeDir, 'custom_nodes', 'ComfyUI-Impact-Pack');
      await mkdir(impactDir, { recursive: true });
      await writeFile(path.join(impactDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {}\n', 'utf8');
      if (opts.archivePath) {
        const zip = await readFile(opts.archivePath);
        expect(createHash('sha256').update(zip).digest('hex')).toBe(CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack.trustedArchiveSha256);
        await extractZipBufferSafe(zip, impactDir, { stripSingleTopFolder: true, trustedRootDir: tempRoot });
      }
      if (opts.writeValidReceipt) {
        await writeFile(
          path.join(impactDir, '.dsh-verified-pack.json'),
          JSON.stringify({
            schemaVersion: 1,
            nodeId: 'comfyui_impact_pack',
            pinnedCommit:
              opts.receiptCommitOverride ?? CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack.pinnedCommit,
            trustedArchiveSha256:
              CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack.trustedArchiveSha256,
            installedAt: '2026-12-05T00:00:00.000Z',
          }),
          'utf8',
        );
      }

      let submittedFaceDetailerCalls = 0;
      let submittedPromptGraph: ComfyPromptGraph | null = null;
      const done = createDeferred<void>();
      let wsOnEvent: ((ev: ComfyWsMessageEvent) => void) | null = null;
      const mockClient: Record<string, unknown> = {
        async probeReady() { return true; },
        async connectWs(p: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          wsOnEvent = p.onEvent;
          return { clientId: p.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(p: { prompt: ComfyPromptGraph; promptId?: string }) {
          submittedPromptGraph = p.prompt;
          if (Object.values(p.prompt).some((n) => n.class_type === 'FaceDetailer')) {
            submittedFaceDetailerCalls += 1;
          }
          const pid = p.promptId ?? 'impact-pid-1';
          setTimeout(() => wsOnEvent?.({ kind: 'execution_success', promptId: pid }), 5);
          return { promptId: pid, number: 1, nodeErrors: {} };
        },
        async getHistory() { return null; },
        async freeMemory() {},
      };
      if (opts.objectInfoMode === 'valid') {
        mockClient.getObjectInfo = async () => {
          if (opts.changeAfterStart && pm.pinnedImpactAtStart) {
            await writeFile(path.join(impactDir, '__init__.py'), '# updated after start');
          }
          return {
            ...validObjectInfo,
            FaceDetailer: { ...validObjectInfo.FaceDetailer, python_module: 'custom_nodes.ComfyUI-Impact-Pack' },
            DetailerAdvancedOptionsHook: { ...validObjectInfo.DetailerAdvancedOptionsHook, python_module: 'custom_nodes.ComfyUI-Impact-Pack' },
          };
        };
      } else if (opts.objectInfoMode === 'unconfirmed_schema') {
        mockClient.getObjectInfo = async () => unconfirmedSameNameObjectInfo;
      } else if (opts.objectInfoMode === 'probe_throws') {
        mockClient.getObjectInfo = async () => {
          throw new Error('GET /object_info failed with HTTP 503');
        };
      }

      const r25Layout = await createMockTrustedComfyLayout(path.dirname(codeDir), {
        codeDir,
        sharedDir: path.join(tempRoot, `shared-${opts.name}`),
      });
      const settings = {
        simulatorMode: 'disabled' as const,
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: r25Layout.comfyCodeDir,
        comfySharedDir: r25Layout.sharedDir,
        pythonExecPath: r25Layout.pythonExecPath,
        hardwareProfile: 'rocm_rx9070xt' as const,
        configuredHardwareProfile: 'rocm_rx9070xt' as const,
        defaultGateMode: 'review_first' as const,
        defaultTier: 'high_1080p' as const,
        autoPurgeAfterJob: false,
        autoPurgeIdleMs: 60_000,
        idlePurgeMinutes: 10,
        watchdogTimeoutMinutes: 10,
        belowNormalPriority: false,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
        cloudTrainerBaseUrl: '',
        cloudTrainerApiKey: '',
      };
      let spawned = false;
      let spawnedChild: (EventEmitter & { kill: () => boolean }) | null = null;
      const pm = new ProcessManager({
        settings,
        probeReady: async () => spawned,
        runtimeTempDir: path.join(tempRoot, `pm-${opts.name}`),
        trustContext: r25Layout.trustContext,
        spawner: () => {
          spawned = true;
          const child = new EventEmitter() as EventEmitter & {
            pid: number;
            killed: boolean;
            exitCode: number | null;
            stdout: EventEmitter;
            stderr: EventEmitter;
            kill: () => boolean;
          };
          child.pid = 42424;
          child.killed = false;
          child.exitCode = null;
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {
            if (!child.killed) {
              child.killed = true;
              child.exitCode = 0;
              child.emit('exit', 0, null);
            }
            return true;
          };
          spawnedChild = child;
          return child as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ProcessManager>[0]['spawner']>>;
        },
        processTreeKiller: async () => {
          spawnedChild?.kill();
        },
        isPidAlive: () => false,
      });
      const wd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const sched = new QueueScheduler({
        settings,
        comfyClient: mockClient as unknown as ComfyClient,
        processManager: pm,
        watchdog: wd,
        resolveCustomNodesDir: () => path.join(codeDir, 'custom_nodes'),
        onJobUpdated: (job) => {
          if (job.status === 'failed' || job.status === 'succeeded') done.resolve();
        },
      } as ConstructorParameters<typeof QueueScheduler>[0]);
      cleanups.push(async () => {
        wd.dispose();
        await sched.dispose();
        await pm.stop();
      });

      let workspace = wsWithFaceDetailer;
      if (opts.archivePath) {
        const ggufDir = path.join(settings.comfySharedDir, 'models', 'unet');
        await mkdir(ggufDir, { recursive: true });
        await writeFile(path.join(ggufDir, 'portrait.gguf'), createValidGgufBuffer({ modelName: 'portrait' }));
        const model = baseHighWs.blocks.model_1!;
        workspace = { ...workspace, blocks: { ...workspace.blocks, ['model_1' as string]: {
          ...model, params: { ...model.params, unetName: 'portrait.gguf' },
        } } };
      }
      const sub = sched.submitWorkspace({ workspace, userApproved: true });
      if (!sub.accepted) {
        return { submittedFaceDetailerCalls, status: 'blocked_at_submit', errorMessage: '', submittedPromptGraph };
      }
      await done.promise;
      const finalJob = sched.getJob(sub.job.jobId)!;
      expect(pm.isExternalUnmanagedInstance).toBe(false);
      return {
        submittedFaceDetailerCalls,
        status: finalJob.status,
        errorMessage: finalJob.errorMessage ?? '',
        submittedPromptGraph,
      };
    };

    it('blocks unverified implementations before submitting FaceDetailer', async () => {
      // 4a. Unknown version (dir exists, no pinned receipt) -> ZERO FaceDetailer submitted!
      const unknownVerRes = await runImpactSubmitScenario({
        name: 'unknown-ver',
        writeValidReceipt: false,
        objectInfoMode: 'valid',
      });
      expect(unknownVerRes.submittedFaceDetailerCalls).toBe(0);
      expect(unknownVerRes.status).toBe('failed');
      expect(unknownVerRes.errorMessage).toContain('E_IMPACT_VERSION_UNVERIFIED');

      // 4b. Mismatched commit version -> ZERO FaceDetailer submitted!
      const wrongCommitRes = await runImpactSubmitScenario({
        name: 'wrong-commit',
        writeValidReceipt: true,
        receiptCommitOverride: '0000000000000000000000000000000000000000',
        objectInfoMode: 'valid',
      });
      expect(wrongCommitRes.submittedFaceDetailerCalls).toBe(0);
      expect(wrongCommitRes.status).toBe('failed');
      expect(wrongCommitRes.errorMessage).toContain('E_IMPACT_VERSION_UNVERIFIED');

      // 4c. Same-name node capability unconfirmed -> ZERO FaceDetailer submitted!
      const unconfirmedSchemaRes = await runImpactSubmitScenario({
        name: 'unconfirmed-schema',
        writeValidReceipt: true,
        objectInfoMode: 'unconfirmed_schema',
      });
      expect(unconfirmedSchemaRes.submittedFaceDetailerCalls).toBe(0);
      expect(unconfirmedSchemaRes.status).toBe('failed');
      expect(unconfirmedSchemaRes.errorMessage).toContain('E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED');

      // 4d. Probe unavailable (/object_info throws) -> ZERO FaceDetailer submitted!
      const probeThrowsRes = await runImpactSubmitScenario({
        name: 'probe-throws',
        writeValidReceipt: true,
        objectInfoMode: 'probe_throws',
      });
      expect(probeThrowsRes.submittedFaceDetailerCalls).toBe(0);
      expect(probeThrowsRes.status).toBe('failed');
      expect(probeThrowsRes.errorMessage).toContain('E_IMPACT_PROBE_UNAVAILABLE');

      // 4e. Probe missing (no getObjectInfo) -> ZERO FaceDetailer submitted!
      const probeMissingRes = await runImpactSubmitScenario({
        name: 'probe-missing',
        writeValidReceipt: true,
        objectInfoMode: 'probe_missing',
      });
      expect(probeMissingRes.submittedFaceDetailerCalls).toBe(0);
      expect(probeMissingRes.status).toBe('failed');
      expect(probeMissingRes.errorMessage).toContain('E_IMPACT_PROBE_UNAVAILABLE');

      const receiptOnly = await runImpactSubmitScenario({
        name: 'receipt-only', writeValidReceipt: true, objectInfoMode: 'valid',
      });
      expect(receiptOnly.status).toBe('failed');
      expect(receiptOnly.submittedFaceDetailerCalls).toBe(0);

    });

    // The verified upstream archive is supplied locally for the real implementation integration.
    const archivePath = process.env.DSH_TEST_IMPACT_ARCHIVE;
    it.skipIf(!archivePath)('uses the pinned Python decoder with GGUF and rejects post-start drift', async () => {
      if (!archivePath) throw new Error('DSH_TEST_IMPACT_ARCHIVE required');
      const valid = await runImpactSubmitScenario({
        name: 'official-source', archivePath, writeValidReceipt: true, objectInfoMode: 'valid',
      });
      expect(valid.status, valid.errorMessage).toBe('succeeded');
      expect(valid.submittedFaceDetailerCalls).toBe(1);
      const graph = Object.values((valid.submittedPromptGraph ?? {}) as ComfyPromptGraph);
      expect(graph.some((n) => n.class_type === 'UnetLoaderGGUF')).toBe(true);
      const hook = graph.find((n) => n.class_type === 'DetailerAdvancedOptionsHook')!;
      expect(hook.inputs).toMatchObject({ vae_decode_mode: 'tiled', vae_tile_size: 512, vae_tile_overlap: 64 });
      const capture = await promisify(execFile)(process.env.DSH_TEST_PYTHON ?? 'python', [
        'tests/fixtures/impact-decode-contract.py', archivePath, JSON.stringify(hook.inputs),
      ]);
      expect(JSON.parse(capture.stdout)).toEqual([[512, 64]]);
      const drift = await runImpactSubmitScenario({
        name: 'updated-source', archivePath, changeAfterStart: true, writeValidReceipt: true, objectInfoMode: 'valid',
      });
      expect(drift.status).toBe('failed');
      expect(drift.submittedFaceDetailerCalls).toBe(0);
    });

    it('records the FaceDetailer tiled-decode call in the simulator', async () => {
      const sim = new Rx9070XtSimulator({
        stepIntervalMs: 2,
        envSnapshot: {
          ...DEFAULT_RX9070XT_ENV_SNAPSHOT,
          customNodes: ['comfyui_impact_pack'],
        },
      });
      const simInfo = await sim.start();
      cleanups.push(() => sim.stop());

      const simSettings = hostPlugin.createHostSettingsReader({
        simulatorMode: 'rx9070xt_twin',
        comfyBaseUrl: simInfo.baseUrl,
        comfySharedDir: path.join(tempRoot, 'sim-shared'),
        comfyInstallDir: path.join(tempRoot, 'sim-comfy'),
      });
      const simRuntime = hostPlugin.createHostRuntime(simSettings, {
        runtimeTempDir: path.join(tempRoot, 'sim-rt'),
        simulator: sim,
      });
      cleanups.push(() => simRuntime.dispose());

      const okSub = simRuntime.queueScheduler.submitWorkspace({
        workspace: wsWithFaceDetailer,
        userApproved: true,
      });
      expect(okSub.accepted).toBe(true);
      if (!okSub.accepted) throw new Error('Expected accepted');

      const okDeadline = Date.now() + 8_000;
      let finalOkStatus = 'queued';
      while (Date.now() < okDeadline) {
        const job = simRuntime.queueScheduler.getJob(okSub.job.jobId);
        if (job && (job.status === 'succeeded' || job.status === 'failed')) {
          finalOkStatus = job.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalOkStatus).toBe('succeeded');
      const tiledDecodes = sim.getTiledVaeDecodeInvocations();
      expect(tiledDecodes).toContainEqual(
        expect.objectContaining({
          nodeClass: 'FaceDetailer',
          tileSize: 512,
          overlap: 64,
        }),
      );
    });
  });
});
