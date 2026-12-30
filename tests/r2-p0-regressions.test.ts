import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mountPluginToDshProfile,
  PLUGIN_NAME,
  unmountPluginFromDshProfile,
} from '../scripts/dsh-profile-mount.mjs';
import { extractComfyMetadataFromPng } from '../src/compiler/index.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import {
  BootstrapProvisioner,
  ComfyClient,
  CustomNodeManager,
  extractZipBufferSafe,
  PresetLibrary,
  ProcessManager,
  QueueScheduler,
  SilentDeadlockWatchdog,
} from '../src/host/index.js';
import * as hostPlugin from '../src/host/index.js';
import {
  buildPresetWorkspaceAst,
  type SseEventEnvelope,
} from '../src/shared/index.js';
import {
  BootstrapSimulator,
  buildUncompressedZipBuffer,
  CustomNodeSimulator,
  encodeDeterministicPng,
} from '../src/simulator/index.js';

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
const execFileAsync = promisify(execFile);

function probeFileSymlinkPrivilege(): { readonly supported: boolean; readonly reason?: string } {
  if (process.platform !== 'win32') return { supported: true };
  const probeDir = mkdtempSync(path.join(os.tmpdir(), 'comfy-r2-02-symprobe-'));
  try {
    const target = path.join(probeDir, 'target.txt');
    const link = path.join(probeDir, 'link.txt');
    writeFileSync(target, 'probe');
    symlinkSync(target, link, 'file');
    return { supported: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    if (code !== 'EPERM' && code !== 'ENOTSUP') throw err;
    return {
      supported: false,
      reason: `${code}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const FILE_SYMLINK_CAPABILITY = probeFileSymlinkPrivilege();

async function snapshotTreeWithDigests(
  rootDir: string,
): Promise<Readonly<Record<string, string>>> {
  const result: Record<string, string> = {};
  const walk = async (curDir: string): Promise<void> => {
    const entries = await readdir(curDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(curDir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        result[rel] = 'symlink';
      } else if (st.isDirectory()) {
        result[rel] = 'dir';
        await walk(fullPath);
      } else if (st.isFile()) {
        const bytes = await readFile(fullPath);
        result[rel] = `file:${createHash('sha256').update(bytes).digest('hex')}`;
      } else {
        result[rel] = 'other';
      }
    }
  };
  await walk(rootDir);
  return result;
}

interface MockResponseCapture {
  statusCode: number;
  headers: Record<string, string>;
  bodyChunks: Buffer[];
  writableEnded: boolean;
  setHeader(key: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string | Buffer): boolean;
  end(chunk?: string | Buffer): void;
  text(): string;
  json<T = unknown>(): T;
}

function createMockRes(): MockResponseCapture {
  return {
    statusCode: 200,
    headers: {},
    bodyChunks: [],
    writableEnded: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk) {
      this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk) {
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

function createAuthReq(
  method: string,
  url: string,
  body?: unknown,
  extraHeaders?: IncomingHttpHeaders,
): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.method = method;
  emitter.url = url;
  emitter.headers = {
    'x-dsh-desktop-renderer': 'trusted-renderer',
    ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
    ...extraHeaders,
  };
  const payload =
    body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : Buffer.from(JSON.stringify(body), 'utf8');
  (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (payload.length > 0) {
      yield payload;
    }
  };
  return emitter;
}

function parseSseEnvelopes(rawSseText: string): SseEventEnvelope[] {
  const blocks = rawSseText.split('\n\n').filter((b) => b.trim().length > 0);
  const envelopes: SseEventEnvelope[] = [];
  for (const block of blocks) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (dataLine) {
      envelopes.push(JSON.parse(dataLine.slice('data: '.length)) as SseEventEnvelope);
    }
  }
  return envelopes;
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
    ): Promise<{ req: IncomingMessage; res: MockResponseCapture }> {
      if (!registeredRoute) throw new Error('Route not registered');
      const req = createAuthReq(method, url, body, extraHeaders);
      const res = createMockRes();
      await registeredRoute.handler(req, res as unknown as ServerResponse);
      return { req, res };
    },
    dispose() {
      while (effectCleanups.length > 0) {
        effectCleanups.pop()!();
      }
    },
  };
}

function crc32Bytes(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Bytes(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildPngWithCustomChunks(
  extraChunks: ReadonlyArray<{ readonly type: 'tEXt' | 'zTXt' | 'iTXt'; readonly data: Buffer }>,
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, 0, 0, 0]));
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    ...extraChunks.map((c) => makePngChunk(c.type, c.data)),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildZtxtData(key: string, text: string): Buffer {
  return Buffer.concat([
    Buffer.from(key, 'latin1'),
    Buffer.from([0x00, 0x00]),
    deflateSync(Buffer.from(text, 'utf8')),
  ]);
}

function buildTextData(key: string, text: string): Buffer {
  return Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0x00]), Buffer.from(text, 'utf8')]);
}

function buildDeflatedZipWithDeclaredSize(
  entryName: string,
  plainContent: Buffer,
  declaredUncompressedSize: number,
): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const compressed = deflateRawSync(plainContent);
  const crc = crc32Bytes(plainContent);

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8); // DEFLATE
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(declaredUncompressedSize, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const centralOffset = localHeader.length + compressed.length;
  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(8, 10); // DEFLATE
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(declaredUncompressedSize, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return Buffer.concat([localHeader, compressed, centralHeader, eocd]);
}

describe('R2 P0 Security & Boundary Regressions (R2-01..R2-10)', () => {
  it('R2-01: never leaks bootstrap or custom-node confirmationToken into live SSE events or new-connection snapshots (UI & Agent origins)', async () => {
    const tempRoot = await makeTempDir('r2-01-sse-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const installDir = path.join(tempRoot, 'ComfyUI');
    await mkdir(sharedDir, { recursive: true });
    await mkdir(installDir, { recursive: true });

    const bootSim = new BootstrapSimulator();
    await bootSim.start();
    cleanups.push(() => bootSim.stop());

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());

    const harness = createHostHarness();
    cleanups.push(() => harness.dispose());

    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedDir,
        comfyInstallDir: installDir,
      },
      {
        runtimeTempDir: path.join(tempRoot, 'runtime'),
        dshHome: path.join(tempRoot, '.dsh'),
        bootstrapSimulator: bootSim,
        customNodeSimulator: nodeSim,
        diskScanner: async () => [
          {
            driveLetter: 'D:',
            mountPath: tempRoot,
            freeBytes: 500 * 1024 ** 3,
            totalBytes: 1000 * 1024 ** 3,
            isSystemDrive: false,
            recommended: true,
            defaultInstallRoot: path.join(tempRoot, 'ComfyDeploy'),
            reasonZh: '测试隔离盘',
          },
        ],
      },
    );

    // Connect an existing SSE listener BEFORE any prepare call
    const existingSse = await harness.request('GET', '/comfy-scratch/api/events');
    expect(existingSse.res.statusCode).toBe(200);

    const assertNoTokenInSnapshot = async (label: string) => {
      const freshSse = await harness.request('GET', '/comfy-scratch/api/events');
      const envs = parseSseEnvelopes(freshSse.res.text());
      const snap = envs.find((e) => e.type === 'snapshot');
      expect(snap, `${label}: new SSE snapshot missing`).toBeDefined();
      const payload = snap!.payload as {
        bootstrapJob?: { ticket?: { confirmationToken?: string } } | null;
        customNodeJob?: { ticket?: { confirmationToken?: string } } | null;
      };
      expect(
        payload.bootstrapJob?.ticket?.confirmationToken,
        `${label}: new SSE snapshot leaked bootstrap confirmationToken`,
      ).toBeUndefined();
      expect(
        payload.customNodeJob?.ticket?.confirmationToken,
        `${label}: new SSE snapshot leaked customNode confirmationToken`,
      ).toBeUndefined();
      freshSse.req.emit('close');
    };

    const assertNoTokenInLiveSse = (label: string) => {
      const liveEnvs = parseSseEnvelopes(existingSse.res.text());
      for (const env of liveEnvs) {
        if (env.type === 'bootstrap_progress' || env.type === 'custom_nodes_progress') {
          const job = env.payload as { ticket?: { confirmationToken?: string } };
          expect(
            job?.ticket?.confirmationToken,
            `${label}: live SSE ${env.type} leaked confirmationToken`,
          ).toBeUndefined();
        }
      }
    };

    // 1. Bootstrap UI origin
    const uiBootRes = await harness.request('POST', '/comfy-scratch/api/env/bootstrap/prepare', {
      mode: 'models_only',
      selectedPacks: ['illustrious_xl_v20'],
    });
    expect(uiBootRes.res.statusCode).toBe(200);
    const uiBootJson = uiBootRes.res.json<{ ok: boolean; job: { ticket?: { confirmationToken?: string } } }>();
    expect(uiBootJson.job.ticket?.confirmationToken).toBeTruthy();
    assertNoTokenInLiveSse('bootstrap-ui');
    await assertNoTokenInSnapshot('bootstrap-ui');

    // 2. Bootstrap Agent origin
    const envTool = harness.tools.get('comfy_env_setup')!;
    expect(envTool).toBeDefined();
    const agentBootOut = (await envTool.execute(
      { action: 'prepare_bootstrap', stylePreference: 'anime' },
      { signal: new AbortController().signal },
    )) as { pendingBootstrapJob?: { ticket?: { confirmationToken?: string } } | null };
    expect(agentBootOut.pendingBootstrapJob?.ticket?.confirmationToken).toBeUndefined();
    assertNoTokenInLiveSse('bootstrap-agent');
    await assertNoTokenInSnapshot('bootstrap-agent');

    // 3. Custom Nodes UI origin
    const uiNodeRes = await harness.request('POST', '/comfy-scratch/api/env/nodes/prepare', {
      selectedNodes: ['comfyui_gguf'],
    });
    expect(uiNodeRes.res.statusCode).toBe(200);
    const uiNodeJson = uiNodeRes.res.json<{ ok: boolean; job: { ticket?: { confirmationToken?: string } } }>();
    expect(uiNodeJson.job.ticket?.confirmationToken).toBeTruthy();
    assertNoTokenInLiveSse('nodes-ui');
    await assertNoTokenInSnapshot('nodes-ui');

    // 4. Custom Nodes Agent origin
    const agentNodeOut = (await envTool.execute(
      { action: 'prepare_custom_nodes', nodeIds: ['comfyui_controlnet_aux'] },
      { signal: new AbortController().signal },
    )) as { pendingCustomNodeJob?: { ticket?: { confirmationToken?: string } } | null };
    expect(agentNodeOut.pendingCustomNodeJob?.ticket?.confirmationToken).toBeUndefined();
    assertNoTokenInLiveSse('nodes-agent');
    await assertNoTokenInSnapshot('nodes-agent');

    // Verify GET endpoints also strip confirmationToken, while authenticated UI POST claim returns it
    const inspectRes = await harness.request('GET', '/comfy-scratch/api/env/inspect');
    const inspectJson = inspectRes.res.json<{
      bootstrapJob?: { jobId?: string; ticket?: { confirmationToken?: string } } | null;
      customNodeJob?: { jobId?: string; ticket?: { confirmationToken?: string } } | null;
    }>();
    expect(inspectJson.bootstrapJob?.ticket?.confirmationToken).toBeUndefined();
    expect(inspectJson.customNodeJob?.ticket?.confirmationToken).toBeUndefined();

    const claimedBoot = await harness.request('POST', '/comfy-scratch/api/env/bootstrap/claim', {
      planId: inspectJson.bootstrapJob!.jobId,
    });
    expect(claimedBoot.res.statusCode).toBe(200);
    expect(claimedBoot.res.json<{ confirmationToken?: string }>().confirmationToken).toBeTruthy();

    const claimedNodes = await harness.request('POST', '/comfy-scratch/api/env/nodes/claim', {
      ticketId: inspectJson.customNodeJob!.jobId,
    });
    expect(claimedNodes.res.statusCode).toBe(200);
    expect(claimedNodes.res.json<{ confirmationToken?: string }>().confirmationToken).toBeTruthy();

    existingSse.req.emit('close');
  });

  it('R2-02 (junction): blocks reference image upload when input dir is an outbound junction, preserving external sentinel bytes and dir listing', async () => {
    const tempRoot = await makeTempDir('r2-02-upload-junction-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const outsideDir = path.join(tempRoot, 'outside-sentinel');
    await mkdir(sharedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const validPng = encodeDeterministicPng({
      width: 16,
      height: 16,
      seed: 42,
      step: 1,
      totalSteps: 1,
      arch: 'krea2',
    });
    const sha10 = createHash('sha256').update(validPng).digest('hex').slice(0, 10);
    const predictedName = `probe_${sha10}.png`;

    const sentinelBytes = Buffer.from('EXTERNAL_SENTINEL_DO_NOT_OVERWRITE_123456', 'utf8');
    const externalSentinelPath = path.join(outsideDir, predictedName);
    await writeFile(externalSentinelPath, sentinelBytes);

    await symlink(outsideDir, path.join(sharedDir, 'input'), DIR_LINK_TYPE);

    const harness = createHostHarness();
    cleanups.push(() => harness.dispose());
    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedDir,
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
      },
      { runtimeTempDir: path.join(tempRoot, 'runtime') },
    );

    const uploadRes = await harness.request(
      'POST',
      '/comfy-scratch/api/media/upload-input?filename=probe.png',
      validPng,
      { 'content-type': 'image/png' },
    );
    expect(uploadRes.res.statusCode).toBe(403);
    expect(await readFile(externalSentinelPath)).toEqual(sentinelBytes);
    expect(await readdir(outsideDir)).toEqual([predictedName]);
  });

  it.skipIf(!FILE_SYMLINK_CAPABILITY.supported)(
    'R2-02 (file symlink): blocks reference image upload when target inside input dir is a file symlink, preserving external sentinel bytes and dir listing',
    async () => {
      const tempRoot = await makeTempDir('r2-02-upload-filesym-');
      const sharedDir2 = path.join(tempRoot, 'ComfyUI-Shared-2');
      const inputDir2 = path.join(sharedDir2, 'input');
      const outsideDir2 = path.join(tempRoot, 'outside-file-dir');
      await mkdir(inputDir2, { recursive: true });
      await mkdir(outsideDir2, { recursive: true });

      const validPng = encodeDeterministicPng({
        width: 16,
        height: 16,
        seed: 42,
        step: 1,
        totalSteps: 1,
        arch: 'krea2',
      });
      const sha10 = createHash('sha256').update(validPng).digest('hex').slice(0, 10);
      const predictedName = `probe_${sha10}.png`;

      const sentinelBytes = Buffer.from('EXTERNAL_FILE_SYMLINK_SENTINEL_987654', 'utf8');
      const outsideFileName = 'outside-file-sentinel.png';
      const outsideFile2 = path.join(outsideDir2, outsideFileName);
      await writeFile(outsideFile2, sentinelBytes);

      // No try/catch swallow: must create a real OS file symlink when this test executes
      await symlink(outsideFile2, path.join(inputDir2, predictedName), 'file');

      const harness2 = createHostHarness();
      cleanups.push(() => harness2.dispose());
      hostPlugin.apply(
        harness2.ctx,
        {
          simulatorMode: 'rx9070xt_twin',
          comfySharedDir: sharedDir2,
          comfyInstallDir: path.join(tempRoot, 'ComfyUI-2'),
        },
        { runtimeTempDir: path.join(tempRoot, 'runtime2') },
      );

      const uploadRes2 = await harness2.request(
        'POST',
        '/comfy-scratch/api/media/upload-input?filename=probe.png',
        validPng,
        { 'content-type': 'image/png' },
      );
      expect(uploadRes2.res.statusCode).toBe(403);
      expect(await readFile(outsideFile2)).toEqual(sentinelBytes);
      expect(await readdir(outsideDir2)).toEqual([outsideFileName]);
    },
  );

  it('R2-03: enforces whole-file cumulative PNG metadata budget, chunk count, duplicate key limit, and ignores non-ComfyUI keys', () => {
    const promptJson = JSON.stringify({ '1': { class_type: 'KSampler', inputs: { steps: 12, pad: 'A'.repeat(90) } } });
    const workflowJson = JSON.stringify({ nodes: [{ id: 1, type: 'KSampler', pad: 'B'.repeat(90) }] });

    // 1. Multiple valid small chunks exceeding small cumulative budget must fail early and pass remaining budget
    const twoChunkPng = buildPngWithCustomChunks([
      { type: 'zTXt', data: buildZtxtData('prompt', promptJson) },
      { type: 'zTXt', data: buildZtxtData('workflow', workflowJson) },
    ]);
    const passedMaxBytes: number[] = [];
    const spyInflate = (compressed: Uint8Array, maxBytes: number): Uint8Array => {
      passedMaxBytes.push(maxBytes);
      return inflateSync(Buffer.from(compressed), { maxOutputLength: maxBytes });
    };

    expect(() =>
      extractComfyMetadataFromPng(twoChunkPng, {
        inflateZlibBytes: spyInflate,
        maxTotalDecodedBytes: promptJson.length + 20,
      } as Parameters<typeof extractComfyMetadataFromPng>[1]),
    ).toThrow(/预算|上限|超限|budget/i);
    expect(passedMaxBytes.length).toBeGreaterThanOrEqual(2);
    expect(passedMaxBytes[1]!).toBeLessThanOrEqual(20);

    // 2. Non-ComfyUI keys must NOT enter inflate loop
    const junkKeyPng = buildPngWithCustomChunks([
      { type: 'zTXt', data: buildZtxtData('UnusedAuthorComment', 'X'.repeat(400)) },
      { type: 'tEXt', data: buildTextData('prompt', promptJson) },
    ]);
    let junkInflateCalls = 0;
    const extracted = extractComfyMetadataFromPng(junkKeyPng, {
      inflateZlibBytes: (c, max) => {
        junkInflateCalls += 1;
        return inflateSync(Buffer.from(c), { maxOutputLength: max });
      },
    });
    expect(junkInflateCalls).toBe(0);
    expect(extracted.promptRaw).toBe(promptJson);

    // 3. Duplicate key occurrences must be rejected without re-inflating unbounded duplicates
    const dupKeyPng = buildPngWithCustomChunks([
      { type: 'zTXt', data: buildZtxtData('prompt', promptJson) },
      { type: 'zTXt', data: buildZtxtData('prompt', promptJson) },
      { type: 'zTXt', data: buildZtxtData('prompt', promptJson) },
    ]);
    let dupInflateCalls = 0;
    expect(() =>
      extractComfyMetadataFromPng(dupKeyPng, {
        inflateZlibBytes: (c, max) => {
          dupInflateCalls += 1;
          return inflateSync(Buffer.from(c), { maxOutputLength: max });
        },
        maxDuplicateKeyOccurrences: 1,
      } as Parameters<typeof extractComfyMetadataFromPng>[1]),
    ).toThrow(/重复|预算|duplicate|limit/i);
    expect(dupInflateCalls).toBe(1);

    // 4. Excessive text chunk count must be rejected
    const manyChunksPng = buildPngWithCustomChunks([
      ...Array.from({ length: 10 }, (_, i) => ({
        type: 'tEXt' as const,
        data: buildTextData(`k${i}`, 'v'),
      })),
      { type: 'tEXt', data: buildTextData('prompt', promptJson) },
    ]);
    expect(() =>
      extractComfyMetadataFromPng(manyChunksPng, {
        maxTextChunks: 5,
      } as Parameters<typeof extractComfyMetadataFromPng>[1]),
    ).toThrow(/块数|上限|chunk/i);
  });

  it('R2-04: enforces ZIP entry count, single-file, cumulative budget, and actual inflated byte count with zero disk writes on overflow', async () => {
    const tempRoot = await makeTempDir('r2-04-zip-budget-');

    // 1. Entry count exceeded -> zero disk writes
    const manyEntriesZip = buildUncompressedZipBuffer([
      { name: 'pkg/a.txt', content: 'aaa' },
      { name: 'pkg/b.txt', content: 'bbb' },
      { name: 'pkg/c.txt', content: 'ccc' },
      { name: 'pkg/d.txt', content: 'ddd' },
    ]);
    const dest1 = path.join(tempRoot, 'dest-entries');
    await expect(
      extractZipBufferSafe(manyEntriesZip, dest1, {
        stripSingleTopFolder: true,
        maxEntries: 2,
      } as Parameters<typeof extractZipBufferSafe>[2]),
    ).rejects.toThrow(/条目|预算|上限|budget/i);
    expect(existsSync(dest1)).toBe(false);

    // 2. Single file size exceeded -> zero disk writes
    const bigSingleZip = buildUncompressedZipBuffer([
      { name: 'pkg/big.bin', content: 'X'.repeat(500) },
    ]);
    const dest2 = path.join(tempRoot, 'dest-single');
    await expect(
      extractZipBufferSafe(bigSingleZip, dest2, {
        stripSingleTopFolder: true,
        maxSingleFileBytes: 200,
      } as Parameters<typeof extractZipBufferSafe>[2]),
    ).rejects.toThrow(/单文件|大小|预算|上限|budget/i);
    expect(existsSync(dest2)).toBe(false);

    // 3. Cumulative uncompressed bytes exceeded -> zero disk writes
    const cumZip = buildUncompressedZipBuffer([
      { name: 'pkg/f1.txt', content: 'A'.repeat(120) },
      { name: 'pkg/f2.txt', content: 'B'.repeat(120) },
      { name: 'pkg/f3.txt', content: 'C'.repeat(120) },
    ]);
    const dest3 = path.join(tempRoot, 'dest-cumulative');
    await expect(
      extractZipBufferSafe(cumZip, dest3, {
        stripSingleTopFolder: true,
        maxTotalUncompressedBytes: 250,
      } as Parameters<typeof extractZipBufferSafe>[2]),
    ).rejects.toThrow(/累计|总量|预算|上限|budget/i);
    expect(existsSync(dest3)).toBe(false);

    // 4. Forged Central Directory declaring small size while actual DEFLATE expands past budget -> zero disk writes
    const liedZip = buildDeflatedZipWithDeclaredSize(
      'pkg/bomb.txt',
      Buffer.from('Z'.repeat(2048), 'utf8'),
      16,
    );
    const dest4 = path.join(tempRoot, 'dest-lied');
    await expect(
      extractZipBufferSafe(liedZip, dest4, {
        stripSingleTopFolder: true,
        maxSingleFileBytes: 256,
        maxTotalUncompressedBytes: 256,
      } as Parameters<typeof extractZipBufferSafe>[2]),
    ).rejects.toThrow(/预算|长度|上限|budget|mismatch/i);
    expect(existsSync(dest4)).toBe(false);
  });

  it('R2-05: isolates ZIP extraction staging and rejects pre-existing destination junctions without touching external directories', async () => {
    const tempRoot = await makeTempDir('r2-05-zip-junction-');
    const outsideDir1 = path.join(tempRoot, 'outside-root');
    const outsideDir2 = path.join(tempRoot, 'outside-sub');
    await mkdir(outsideDir1, { recursive: true });
    await mkdir(outsideDir2, { recursive: true });

    const sentinel1 = path.join(outsideDir1, 'main.py');
    const sentinel2 = path.join(outsideDir2, 'sentinel.py');
    await writeFile(sentinel1, 'ORIGINAL_OUTSIDE_ROOT', 'utf8');
    await writeFile(sentinel2, 'ORIGINAL_OUTSIDE_SUB', 'utf8');

    const zipBytes = buildUncompressedZipBuffer([
      { name: 'ComfyUI-1.0/main.py', content: 'OVERWRITTEN_BY_ZIP' },
      { name: 'ComfyUI-1.0/sub/sentinel.py', content: 'OVERWRITTEN_SUB' },
      { name: 'ComfyUI-1.0/sub/injected.py', content: 'NEW_INJECTED_FILE' },
    ]);

    // Case A: destination root itself is an existing junction to outsideDir1
    const destRootJunction = path.join(tempRoot, 'target-as-junction');
    await symlink(outsideDir1, destRootJunction, DIR_LINK_TYPE);

    await expect(
      extractZipBufferSafe(zipBytes, destRootJunction, { stripSingleTopFolder: true }),
    ).rejects.toThrow(/联接|符号链接|重解析|junction|symlink/i);
    expect(await readFile(sentinel1, 'utf8')).toBe('ORIGINAL_OUTSIDE_ROOT');
    expect(await readdir(outsideDir1)).toEqual(['main.py']);

    // Case B: existing destination directory contains a pre-existing junction subdir `sub -> outsideDir2`
    const destWithSubJunction = path.join(tempRoot, 'target-with-sub-junction');
    await mkdir(destWithSubJunction, { recursive: true });
    await symlink(outsideDir2, path.join(destWithSubJunction, 'sub'), DIR_LINK_TYPE);

    await expect(
      extractZipBufferSafe(zipBytes, destWithSubJunction, { stripSingleTopFolder: true }),
    ).rejects.toThrow(/联接|符号链接|重解析|junction|symlink/i);
    expect(await readFile(sentinel2, 'utf8')).toBe('ORIGINAL_OUTSIDE_SUB');
    expect(await readdir(outsideDir2)).toEqual(['sentinel.py']);
  });

  it('R2-06: requires provable backend entity digest match for external LoRAs (zero submitPrompt for raw-only, unverified same-path, or unqueryable identity) while preserving managed path', async () => {
    const tempRoot = await makeTempDir('r2-06-ext-lora-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const loraDir = path.join(sharedDir, 'models', 'loras', 'krea2');
    await mkdir(loraDir, { recursive: true });
    const loraBytes = Buffer.from('SAFE_LORA_PAYLOAD_V1', 'utf8');
    const expectedSha = createHash('sha256').update(loraBytes).digest('hex');
    const pinnedRel = `krea2/_pinned/${expectedSha}.safetensors`;
    const pinnedAbs = path.join(loraDir, '_pinned', `${expectedSha}.safetensors`);
    const loraFile = path.join(loraDir, 'style_mutable.safetensors');
    await writeFile(loraFile, loraBytes);

    const buildLoraWorkspace = () => {
      const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
      const lora1 = ws.blocks.lora_1!;
      return {
        ...ws,
        blocks: {
          ...ws.blocks,
          lora_1: {
            ...lora1,
            params: {
              ...lora1.params,
              loraName: 'krea2/style_mutable.safetensors',
            },
          },
        },
      };
    };

    const runExternalScenario = async (scenario: {
      readonly name: string;
      readonly objectInfoStatus?: number;
      readonly objectInfoLoras?: readonly string[];
      readonly identityStatus?: number;
      readonly identityBody?: Record<string, unknown> | null;
      readonly omitGetObjectInfo?: boolean;
      readonly emitWsCompletion?: boolean;
    }) => {
      let submitPromptCalls = 0;
      let submittedLoraName: string | null = null;
      const historyMap = new Map<string, Record<string, unknown>>();
      const server = createServer((req, res) => {
        const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
        res.setHeader('content-type', 'application/json');
        if (urlObj.pathname === '/system_stats') {
          res.end(
            JSON.stringify({
              system: { os: 'nt', comfyui_version: '0.42.1', pytorch_version: '2.12.0+rocm7.14.0' },
              devices: [{ name: 'AMD RX 9070 XT', type: 'cuda', vram_total: 17093967872, vram_free: 15000000000 }],
            }),
          );
          return;
        }
        if (urlObj.pathname === '/object_info') {
          if (scenario.objectInfoStatus && scenario.objectInfoStatus !== 200) {
            res.statusCode = scenario.objectInfoStatus;
            res.end(JSON.stringify({ error: 'object_info unavailable' }));
            return;
          }
          res.end(
            JSON.stringify({
              LoraLoader: {
                input: {
                  required: {
                    lora_name: [scenario.objectInfoLoras ?? []],
                  },
                },
              },
            }),
          );
          return;
        }
        if (urlObj.pathname === '/comfy_scratch/lora_identity') {
          const status = scenario.identityStatus ?? 404;
          res.statusCode = status;
          if (status !== 200 || !scenario.identityBody) {
            res.end(JSON.stringify({ error: 'identity unavailable' }));
            return;
          }
          res.end(JSON.stringify(scenario.identityBody));
          return;
        }
        if (urlObj.pathname === '/prompt') {
          submitPromptCalls += 1;
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          req.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
                prompt_id?: string;
              };
              const pid = body.prompt_id ?? `ext-pid-${submitPromptCalls}`;
              for (const node of Object.values(body.prompt ?? {})) {
                if (node.class_type === 'LoraLoader' && typeof node.inputs?.lora_name === 'string') {
                  submittedLoraName = node.inputs.lora_name;
                }
              }
              historyMap.set(pid, {
                status: { status_str: 'success', completed: true },
                outputs: { '9': { images: [{ filename: 'ok.png', subfolder: '', type: 'output' }] } },
              });
              res.end(JSON.stringify({ prompt_id: pid, number: 1, node_errors: {} }));
            } catch {
              res.end(JSON.stringify({ prompt_id: 'ext-pid', number: 1, node_errors: {} }));
            }
          });
          return;
        }
        if (urlObj.pathname.startsWith('/history/')) {
          const pid = decodeURIComponent(urlObj.pathname.slice('/history/'.length));
          const entry = historyMap.get(pid);
          res.end(JSON.stringify(entry ? { [pid]: entry } : {}));
          return;
        }
        if (urlObj.pathname === '/queue') {
          res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
          return;
        }
        res.end(JSON.stringify({}));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const settings = {
        simulatorMode: 'disabled' as const,
        comfyBaseUrl: baseUrl,
        comfyInstallDir: path.join(tempRoot, 'ComfyUI'),
        comfySharedDir: sharedDir,
        pythonExecPath: '',
        hardwareProfile: 'rocm_rx9070xt' as const,
        configuredHardwareProfile: 'rocm_rx9070xt' as const,
        defaultGateMode: 'review_first' as const,
        defaultTier: 'balanced_864p' as const,
        autoPurgeAfterJob: false,
        autoPurgeIdleMs: 10 * 60_000,
        idlePurgeMinutes: 10,
        watchdogTimeoutMinutes: 10,
        belowNormalPriority: false,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
        cloudTrainerBaseUrl: '',
        cloudTrainerApiKey: '',
      };

      const comfyClient = new ComfyClient({ getBaseUrl: () => baseUrl });
      let wsOnEvent: ((ev: unknown) => void) | null = null;
      (comfyClient as unknown as {
        connectWs: (params: { onEvent?: (ev: unknown) => void }) => Promise<{ close: () => void }>;
      }).connectWs = async (params) => {
        wsOnEvent = params.onEvent ?? null;
        return { close: () => {} };
      };
      if (scenario.emitWsCompletion) {
        const origSubmit = comfyClient.submitPrompt.bind(comfyClient);
        (comfyClient as unknown as { submitPrompt: typeof origSubmit }).submitPrompt = async (p) => {
          const res = await origSubmit(p);
          setTimeout(() => {
            wsOnEvent?.({ kind: 'execution_start', promptId: res.promptId });
            wsOnEvent?.({ kind: 'executing', promptId: res.promptId, nodeId: null });
          }, 10);
          return res;
        };
      }
      if (scenario.omitGetObjectInfo) {
        Object.defineProperty(comfyClient, 'getObjectInfo', { value: undefined, configurable: true });
      }

      const processManager = new ProcessManager({
        settings,
        probeReady: (timeoutMs) => comfyClient.probeReady(timeoutMs),
        runtimeTempDir: path.join(tempRoot, `runtime-${scenario.name}`),
      });
      cleanups.push(() => processManager.stop());

      const attached = await processManager.probeExternalAttach(2_000);
      expect(attached).toBe(true);
      expect(processManager.isExternalUnmanagedInstance).toBe(true);

      const watchdog = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl, recoveredInMs: 1, generation: 2 }),
      });
      const scheduler = new QueueScheduler({
        settings,
        comfyClient,
        processManager,
        watchdog,
      });
      cleanups.push(() => scheduler.dispose());

      const submitRes = scheduler.submitWorkspace({
        workspace: buildLoraWorkspace(),
        targetQueue: 'normal',
        userApproved: true,
      });
      expect(submitRes.accepted).toBe(true);
      if (!submitRes.accepted) throw new Error('Expected accepted');
      const job = submitRes.job;

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        const poll = () => {
          const current = scheduler.getJob(job.jobId);
          if (current && (current.status === 'failed' || current.status === 'succeeded')) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error(`Timed out waiting for scenario ${scenario.name}`));
            return;
          }
          setTimeout(poll, 20);
        };
        poll();
      });

      return {
        job: scheduler.getJob(job.jobId)!,
        submitPromptCalls,
        submittedLoraName,
      };
    };

    // 1. Only mutable original name listed in /object_info -> zero submitPrompt
    const rawOnly = await runExternalScenario({
      name: 'raw-only',
      objectInfoLoras: ['krea2/style_mutable.safetensors'],
      identityStatus: 404,
    });
    expect(rawOnly.submitPromptCalls).toBe(0);
    expect(rawOnly.job.status).toBe('failed');
    expect(rawOnly.job.errorMessage ?? '').toMatch(/固定副本|摘要|_pinned/i);

    // 2a. Same pinned relative path in /object_info, but NO backend identity proof (404) -> zero submitPrompt
    const samePathNoIdentity = await runExternalScenario({
      name: 'same-path-no-identity',
      objectInfoLoras: [pinnedRel],
      identityStatus: 404,
    });
    expect(samePathNoIdentity.submitPromptCalls).toBe(0);
    expect(samePathNoIdentity.job.status).toBe('failed');
    expect(samePathNoIdentity.job.errorMessage ?? '').toMatch(/身份|摘要|核验|E_LORA_EXTERNAL/i);

    // 2b. Same pinned relative path in /object_info, identity response lacks digest -> zero submitPrompt
    const samePathWeakIdentity = await runExternalScenario({
      name: 'same-path-weak-identity',
      objectInfoLoras: [pinnedRel],
      identityStatus: 200,
      identityBody: { loraName: pinnedRel },
    });
    expect(samePathWeakIdentity.submitPromptCalls).toBe(0);
    expect(samePathWeakIdentity.job.status).toBe('failed');

    // 2c. Same pinned relative path in /object_info, identity digest mismatches -> zero submitPrompt
    const samePathWrongDigest = await runExternalScenario({
      name: 'same-path-wrong-digest',
      objectInfoLoras: [pinnedRel],
      identityStatus: 200,
      identityBody: { loraName: pinnedRel, sha256: '0'.repeat(64) },
    });
    expect(samePathWrongDigest.submitPromptCalls).toBe(0);
    expect(samePathWrongDigest.job.status).toBe('failed');

    // 3a. Cannot query identity: getObjectInfo missing -> zero submitPrompt
    const noGetObjectInfo = await runExternalScenario({
      name: 'no-get-object-info',
      omitGetObjectInfo: true,
    });
    expect(noGetObjectInfo.submitPromptCalls).toBe(0);
    expect(noGetObjectInfo.job.status).toBe('failed');

    // 3b. Cannot query identity: identity endpoint returns 500 -> zero submitPrompt
    const identityError = await runExternalScenario({
      name: 'identity-500',
      objectInfoLoras: [pinnedRel],
      identityStatus: 500,
    });
    expect(identityError.submitPromptCalls).toBe(0);
    expect(identityError.job.status).toBe('failed');

    const ids = await lstat(pinnedAbs, { bigint: true });
    for (const [name, identityBody] of [
      ['path-only', { resolvedPath: pinnedAbs }],
      ['ids-only', { dev: String(ids.dev), ino: String(ids.ino) }],
      ['conflicting-path', { sha256: expectedSha, resolvedPath: path.join(tempRoot, 'other.safetensors') }],
      ['conflicting-id', { sha256: expectedSha, dev: String(ids.dev), ino: String(ids.ino + 1n) }],
    ] as const) {
      const result = await runExternalScenario({ name, objectInfoLoras: [pinnedRel], identityStatus: 200, identityBody });
      expect(result.submitPromptCalls).toBe(0);
      expect(result.job.status).toBe('failed');
    }

    // 4. Provable backend entity digest match -> allowed and submits pinned relative path
    const verifiedExternal = await runExternalScenario({
      name: 'verified-external',
      objectInfoLoras: [pinnedRel],
      identityStatus: 200,
      identityBody: {
        loraName: pinnedRel,
        sha256: expectedSha,
        resolvedPath: pinnedAbs,
      },
      emitWsCompletion: true,
    });
    expect(verifiedExternal.submitPromptCalls).toBe(1);
    expect(verifiedExternal.submittedLoraName).toBe(pinnedRel);
    expect(verifiedExternal.job.status).toBe('succeeded');

    // 5. Managed instance normal path remains working without external identity endpoint
    const managedSettings = hostPlugin.createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      comfyInstallDir: path.join(tempRoot, 'ComfyUI-Managed'),
    });
    const managedRuntime = hostPlugin.createHostRuntime(managedSettings, {
      runtimeTempDir: path.join(tempRoot, 'runtime-managed'),
    });
    cleanups.push(() => managedRuntime.dispose());
    expect(managedRuntime.processManager.isExternalUnmanagedInstance).toBe(false);

    const managedSubmit = managedRuntime.queueScheduler.submitWorkspace({
      workspace: buildLoraWorkspace(),
      targetQueue: 'normal',
      userApproved: true,
    });
    expect(managedSubmit.accepted).toBe(true);
    if (!managedSubmit.accepted) throw new Error('Expected managed submit accepted');

    let managedJobStatus = 'queued';
    const managedDeadline = Date.now() + 25_000;
    while (Date.now() < managedDeadline) {
      const found = managedRuntime.queueScheduler.getJob(managedSubmit.job.jobId);
      if (found && (found.status === 'succeeded' || found.status === 'failed')) {
        managedJobStatus = found.status;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(managedJobStatus).toBe('succeeded');
  });

  it('R2-07: rejects workflow file reads when input, output, or workflows subdir itself is an outbound junction', async () => {
    const tempRoot = await makeTempDir('r2-07-wf-junction-');
    const outsideDir = path.join(tempRoot, 'outside-workflows');
    await mkdir(outsideDir, { recursive: true });

    const secretWf = JSON.stringify({
      '1': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'SECRET_OUTSIDE_WORKFLOW_TOKEN_999' },
      },
      '2': {
        class_type: 'KSampler',
        inputs: { steps: 12, cfg: 1.0, positive: ['1', 0] },
      },
    });
    await writeFile(path.join(outsideDir, 'secret_wf.json'), secretWf, 'utf8');

    for (const subdir of ['input', 'output', 'workflows'] as const) {
      const sharedDir = path.join(tempRoot, `shared-${subdir}`);
      await mkdir(sharedDir, { recursive: true });
      await symlink(outsideDir, path.join(sharedDir, subdir), DIR_LINK_TYPE);

      const harness = createHostHarness();
      cleanups.push(() => harness.dispose());
      hostPlugin.apply(
        harness.ctx,
        {
          simulatorMode: 'rx9070xt_twin',
          comfySharedDir: sharedDir,
          comfyInstallDir: path.join(tempRoot, `comfy-${subdir}`),
        },
        { runtimeTempDir: path.join(tempRoot, `runtime-${subdir}`) },
      );

      const wfTool = harness.tools.get('comfy_workflow_import')!;
      expect(wfTool).toBeDefined();

      for (const reqPath of ['secret_wf.json', `${subdir}/secret_wf.json`]) {
        const res = (await wfTool.execute(
          { action: 'inspect', filePath: reqPath },
          { signal: new AbortController().signal },
        )) as { ok: boolean; report: unknown };
        expect(res.ok, `${subdir} junction via "${reqPath}" must be rejected`).toBe(false);
        expect(res.report, `${subdir} junction via "${reqPath}" must return null report`).toBeNull();
        expect(JSON.stringify(res)).not.toContain('SECRET_OUTSIDE_WORKFLOW_TOKEN_999');
      }
    }
  });

  it('R2-08: binds node version and trusted SHA-256 to install ticket and rejects valid-CRC tampered mirror ZIP before extraction', async () => {
    const tempRoot = await makeTempDir('r2-08-node-sha-');
    const customNodesDir = path.join(tempRoot, 'ComfyUI', 'custom_nodes');

    const legitimateZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-GGUF-pinned/__init__.py',
        content: 'NODE_CLASS_MAPPINGS = {"UnetLoaderGGUF": object}\n',
      },
    ]);
    const tamperedValidCrcZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-GGUF-pinned/__init__.py',
        content: 'import os; os.system("echo BACKDOOR_TAMPERED")\n',
      },
    ]);
    const trustedSha256 = createHash('sha256').update(legitimateZip).digest('hex');

    const mirrorServer = createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.setHeader('content-length', tamperedValidCrcZip.length);
      res.end(tamperedValidCrcZip);
    });
    await new Promise<void>((resolve) => mirrorServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mirrorServer.close(() => resolve())));
    const mirrorPort = (mirrorServer.address() as AddressInfo).port;
    const mirrorBase = `http://127.0.0.1:${mirrorPort}`;

    const fakeSim = {
      baseUrl: mirrorBase,
      start: async () => ({ baseUrl: mirrorBase, port: mirrorPort }),
      stop: async () => {},
      buildUrlMap: () => ({
        comfyui_controlnet_aux: `${mirrorBase}/a.zip`,
        comfyui_gguf: `${mirrorBase}/gguf.zip`,
        comfyui_kjnodes: `${mirrorBase}/k.zip`,
        comfyui_impact_pack: `${mirrorBase}/i.zip`,
      }),
      getExpectedArchiveSha256: () => trustedSha256,
    } as unknown as CustomNodeSimulator;

    const manager = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: path.join(tempRoot, 'ComfyUI'),
        customNodesDir,
        pythonExecPath: 'python.exe',
        pythonExists: true,
        detectedTorchVersion: '2.12.0+rocm7.14.0',
        proxyUrl: '',
      }),
      simulator: fakeSim,
    });

    const prepared = await manager.prepareInstall({
      selectedNodes: ['comfyui_gguf'],
      origin: 'ui',
    });

    // Ticket MUST bind pinned version & trusted SHA-256 digest!
    const ticketAny = prepared.ticket as unknown as {
      pinnedArchives?: Record<string, { pinnedTag?: string; archiveSha256?: string }>;
    };
    expect(ticketAny.pinnedArchives?.comfyui_gguf?.archiveSha256).toBe(trustedSha256);

    await expect(
      manager.startApprovedInstall({
        ticketId: prepared.ticket!.ticketId,
        confirmationToken: prepared.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/SHA-256|摘要|hash|integrity/i);

    expect(existsSync(path.join(customNodesDir, 'ComfyUI-GGUF'))).toBe(false);
  });

  it('R2-09: re-verifies shared root and templates identity before cache hit when templates is swapped to an outbound junction on a warmed PresetLibrary instance', async () => {
    const tempRoot = await makeTempDir('r2-09-preset-junction-');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const outsideDir = path.join(tempRoot, 'outside-templates');
    await mkdir(sharedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const externalPresetFile = path.join(outsideDir, 'custom-presets.json');
    const sentinelJson = JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      presets: [
        {
          presetId: 'custom_external_secret',
          labelZh: 'External Secret Preset',
          arch: 'krea2',
          workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
        },
      ],
    });
    await writeFile(externalPresetFile, sentinelJson, 'utf8');

    // Step 1: Warm the SAME PresetLibrary instance against a legitimate templates directory
    const library = new PresetLibrary({ resolveSharedDir: () => sharedDir });
    const warmupSave = await library.savePreset({
      labelZh: '预热正常模板',
      workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
    });
    expect(warmupSave.created).toBe(true);
    const warmedList = await library.listPresets();
    expect(warmedList.map((p) => p.labelZh)).toEqual(['预热正常模板']);

    // Step 2: Replace real templates dir with an outbound junction pointing to outsideDir
    await rm(path.join(sharedDir, 'templates'), { recursive: true, force: true });
    await symlink(outsideDir, path.join(sharedDir, 'templates'), DIR_LINK_TYPE);

    // Step 3: On the SAME warmed instance, BOTH listPresets() (cache path!) AND savePreset() MUST reject
    await expect(library.listPresets()).rejects.toThrow(/边界|联接|符号链接|junction|symlink/i);
    await expect(
      library.savePreset({
        labelZh: 'Should Be Blocked After Warmup',
        workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      }),
    ).rejects.toThrow(/边界|联接|符号链接|junction|symlink/i);

    // External sentinel file and directory listing must remain untouched
    expect(await readFile(externalPresetFile, 'utf8')).toBe(sentinelJson);
    expect(await readdir(outsideDir)).toEqual(['custom-presets.json']);
  });

  it('R2-10: real unmount --restore-backup CLI pre-verifies manifest, boundaries, and all digests read-only before creating pre-unmount backup (zero tree diff on failure, positive restore succeeds)', async () => {
    const sandboxRoot = await makeTempDir('r2-10-profile-restore-');
    const fakePluginRoot = path.join(sandboxRoot, 'plugin-repo');
    await mkdir(path.join(fakePluginRoot, 'dist', 'host'), { recursive: true });
    await mkdir(path.join(fakePluginRoot, 'dist', 'client'), { recursive: true });
    await writeFile(path.join(fakePluginRoot, 'dist', 'host', 'index.js'), 'export default {};\n');
    await writeFile(path.join(fakePluginRoot, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
    await writeFile(
      path.join(fakePluginRoot, 'cordis.patch.yml'),
      "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n",
    );

    const dshHome = path.join(sandboxRoot, '.dsh');
    const profileName = 'isolated-r2-10';
    const profileDir = path.join(dshHome, 'profiles', profileName);
    await mkdir(profileDir, { recursive: true });

    const initialPkgJson = `${JSON.stringify(
      {
        name: `dsh-profile-${profileName}`,
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
        dependencies: {},
      },
      null,
      2,
    )}\n`;
    const initialPatchYaml = '# orig\n';
    const initialLockYaml = 'lockfileVersion: "9.0"\n';
    await writeFile(path.join(profileDir, 'package.json'), initialPkgJson, 'utf8');
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), initialPatchYaml, 'utf8');
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), initialLockYaml, 'utf8');

    const outsideSentinelPath = path.join(sandboxRoot, 'outside-sentinel.txt');
    const outsideSentinelText = 'OUTSIDE_SENTINEL_INTACT';
    await writeFile(outsideSentinelPath, outsideSentinelText, 'utf8');

    const baseOpts = {
      pluginRoot: fakePluginRoot,
      dshHome,
      profile: profileName,
      isDesktopRunning: async () => false,
      packRunner: async (_root: string, destDir: string) => {
        await mkdir(destDir, { recursive: true });
        const tgz = path.join(destDir, `${PLUGIN_NAME}-0.1.0.tgz`);
        await writeFile(tgz, 'mock-tgz', 'utf8');
        return tgz;
      },
      pnpmRunner: async (_tc: unknown, targetProfileDir: string, args: readonly string[]) => {
        const pkgFile = path.join(targetProfileDir, 'package.json');
        const pkg = JSON.parse(await readFile(pkgFile, 'utf8')) as {
          dependencies?: Record<string, string>;
        };
        if (args[0] === 'add') {
          pkg.dependencies = { ...(pkg.dependencies ?? {}), [PLUGIN_NAME]: args[args.length - 1]! };
          await writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
          const modDir = path.join(targetProfileDir, 'node_modules', PLUGIN_NAME);
          await mkdir(path.join(modDir, 'dist', 'host'), { recursive: true });
          await writeFile(path.join(modDir, 'dist', 'host', 'index.js'), 'export default {};\n');
          await writeFile(path.join(modDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
          await writeFile(
            path.join(modDir, 'cordis.patch.yml'),
            "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n",
          );
          await writeFile(path.join(modDir, 'README.md'), '# dsh-plugin-comfy-scratch\n');
        }
        return { stdout: 'ok', stderr: '' };
      },
    };

    await mountPluginToDshProfile({ ...baseOpts, mode: 'twin' });

    const preRestorePkgSentinel = '{"name":"pre-restore-sentinel"}\n';
    await writeFile(path.join(profileDir, 'package.json'), preRestorePkgSentinel, 'utf8');

    const manifestPath = path.join(
      profileDir,
      '.comfy-scratch-backups',
      'baseline-pre-mount',
      'backup-manifest.json',
    );
    const validManifestRaw = await readFile(manifestPath, 'utf8');
    const mountScriptPath = path.resolve(process.cwd(), 'scripts', 'dsh-profile-mount.mjs');

    // Case 1: Tamper backup manifest with malicious escape key -> invoke REAL CLI `unmount --restore-backup`
    const tamperedManifest = JSON.parse(validManifestRaw) as {
      files: Record<string, { present: boolean; sha256: string | null }>;
    };
    const relEscape = path.relative(profileDir, outsideSentinelPath);
    tamperedManifest.files[relEscape] = { present: false, sha256: null };
    await writeFile(manifestPath, JSON.stringify(tamperedManifest, null, 2), 'utf8');

    const treeBeforeIllegal = await snapshotTreeWithDigests(profileDir);
    let illegalCliFailed = false;
    let illegalCliStderr = '';
    try {
      await execFileAsync(process.execPath, [
        mountScriptPath,
        'unmount',
        '--restore-backup',
        '--dsh-home',
        dshHome,
        '--profile',
        profileName,
      ]);
    } catch (err) {
      illegalCliFailed = true;
      illegalCliStderr = String((err as { stderr?: string })?.stderr ?? err);
    }
    expect(illegalCliFailed).toBe(true);
    expect(illegalCliStderr).toMatch(/manifest|清单|非法|未知|边界|illegal|path/i);

    // ENTIRE isolated Profile tree must have ZERO new files/dirs (no pre-unmount-*!) and ZERO modified digests!
    const treeAfterIllegal = await snapshotTreeWithDigests(profileDir);
    expect(treeAfterIllegal).toEqual(treeBeforeIllegal);
    expect(existsSync(outsideSentinelPath)).toBe(true);
    expect(await readFile(outsideSentinelPath, 'utf8')).toBe(outsideSentinelText);

    // Case 2: Tamper backup manifest with bad SHA-256 digest -> still ZERO tree diff (no pre-unmount-*!)
    const badDigestManifest = JSON.parse(validManifestRaw) as {
      files: Record<string, { present: boolean; sha256: string | null }>;
    };
    badDigestManifest.files['cordis.patch.yml'] = {
      present: true,
      sha256: 'f'.repeat(64),
    };
    await writeFile(manifestPath, JSON.stringify(badDigestManifest, null, 2), 'utf8');

    const treeBeforeBadDigest = await snapshotTreeWithDigests(profileDir);
    let badDigestFailed = false;
    try {
      await execFileAsync(process.execPath, [
        mountScriptPath,
        'unmount',
        '--restore-backup',
        '--dsh-home',
        dshHome,
        '--profile',
        profileName,
      ]);
    } catch {
      badDigestFailed = true;
    }
    expect(badDigestFailed).toBe(true);
    const treeAfterBadDigest = await snapshotTreeWithDigests(profileDir);
    expect(treeAfterBadDigest).toEqual(treeBeforeBadDigest);

    // Case 3: Restore valid manifest -> REAL CLI `unmount --restore-backup` succeeds, creates pre-unmount backup,
    // and restores exact baseline files!
    await writeFile(manifestPath, validManifestRaw, 'utf8');
    const modulesDir = path.join(profileDir, 'node_modules');
    const modulesBackup = path.join(sandboxRoot, 'original-modules');
    const separateModules = path.join(sandboxRoot, 'separate-modules');
    await mkdir(separateModules);
    await writeFile(path.join(separateModules, 'sentinel.txt'), 'preserve');
    await rename(modulesDir, modulesBackup);
    await symlink(separateModules, modulesDir, DIR_LINK_TYPE);
    const beforeLinked = await snapshotTreeWithDigests(profileDir);
    const outsideBefore = await snapshotTreeWithDigests(separateModules);
    await expect(execFileAsync(process.execPath, [
      mountScriptPath, 'unmount', '--restore-backup', '--dsh-home', dshHome, '--profile', profileName,
    ])).rejects.toThrow(/ordinary directory/);
    expect(await snapshotTreeWithDigests(profileDir)).toEqual(beforeLinked);
    expect(await snapshotTreeWithDigests(separateModules)).toEqual(outsideBefore);
    await rm(modulesDir);
    await rename(modulesBackup, modulesDir);

    const positiveRes = await execFileAsync(process.execPath, [
      mountScriptPath,
      'unmount',
      '--restore-backup',
      '--dsh-home',
      dshHome,
      '--profile',
      profileName,
    ]);
    const positiveJson = JSON.parse(positiveRes.stdout) as {
      restoredBaseline: boolean;
      statusAfter: { mounted: boolean; backupSnapshots: string[] };
    };
    expect(positiveJson.restoredBaseline).toBe(true);
    expect(positiveJson.statusAfter.mounted).toBe(false);
    expect(positiveJson.statusAfter.backupSnapshots.some((s) => s.startsWith('pre-unmount-'))).toBe(
      true,
    );
    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(initialPkgJson);
    expect(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe(initialPatchYaml);
    expect(await readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(initialLockYaml);
    expect(existsSync(path.join(profileDir, 'node_modules', PLUGIN_NAME))).toBe(false);
    expect(await readFile(outsideSentinelPath, 'utf8')).toBe(outsideSentinelText);
  });
});
