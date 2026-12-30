import { encodeDeterministicPng, Rx9070XtSimulator } from '../src/simulator/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';

const tempDirs: string[] = [];
const activeDisposers: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const fn = activeDisposers.pop();
    try {
      await fn?.();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => { });
  }
});

interface MockHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyBuffer: Buffer;
  bodyText: string;
  json<T = Record<string, unknown>>(): T;
}

async function invokeWebRoute(
  route: WebRoute,
  params: {
    readonly method?: string;
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
): Promise<MockHttpResponse> {
  const method = (params.method ?? 'GET').toUpperCase();
  const rawBody =
    params.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(params.body)
        ? params.body
        : Buffer.from(JSON.stringify(params.body), 'utf8');
  const req = Readable.from(rawBody.length > 0 ? [rawBody] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = params.url;
  req.headers = {
    host: '127.0.0.1:4691',
    ...(params.body !== undefined && !Buffer.isBuffer(params.body)
      ? { 'content-type': 'application/json' }
      : {}),
    ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
    ...(params.headers ?? {}),
  };

  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  let statusCode = 200;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const resObj = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    setHeader(k: string, v: string | number | readonly string[]) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
      resObj.writableEnded = true;
      resolveDone();
    },
    flushHeaders() { },
    writableEnded: false,
  };
  const res = resObj as unknown as ServerResponse;

  await route.handler(req, res);
  await donePromise;
  const bodyBuffer = Buffer.concat(chunks);
  const bodyText = bodyBuffer.toString('utf8');
  return {
    statusCode,
    headers,
    bodyBuffer,
    bodyText,
    json<T = Record<string, unknown>>() {
      return JSON.parse(bodyText) as T;
    },
  };
}

function createHostHarness(
  sharedDir: string,
  options?: {
    readonly stepIntervalMs?: number;
    readonly autoPurgeIdleMs?: number;
    readonly watchdogSilentMs?: number;
    readonly defaultGateMode?: 'review_first' | 'auto_run';
  },
) {
  let registeredRoute: WebRoute | null = null;
  const toolsByName = new Map<string, ToolDefinition>();
  const cleanups: Array<() => void> = [];
  const simulator = new Rx9070XtSimulator({
    stepIntervalMs: options?.stepIntervalMs ?? 8,
  });

  const mockCtx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => 'http://127.0.0.1:4691',
      permits: () => true,
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
    },
    connection: {
      requestRejection: () => undefined,
      authenticatedUrl: (u: string) => u,
    },
    tools: {
      register(def: ToolDefinition) {
        toolsByName.set(def.name, def);
        return () => {
          toolsByName.delete(def.name);
        };
      },
    },
    effect(fn: () => void | (() => void)) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    on() {
      return () => { };
    },
    get() {
      return undefined;
    },
  };

  applyHostPlugin(
    mockCtx as never,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      defaultGateMode: options?.defaultGateMode ?? 'review_first',
      defaultTier: 'balanced_864p',
      autoPurgeIdleMs: options?.autoPurgeIdleMs ?? 0,
      watchdogSilentMs: options?.watchdogSilentMs ?? 1_500,
    },
    {
      runtimeTempDir: sharedDir, simulator,
      watchdogCheckIntervalMs: 20,
    },
  );

  return {
    simulator,
    toolsByName,
    getRoute(): WebRoute {
      if (!registeredRoute) throw new Error('Route not registered');
      return registeredRoute;
    },
    async dispose() {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      await simulator.stop();
    },
  };
}

async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}
import { apply as applyHostPlugin } from '../src/host/index.js';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile, truncate } from 'node:fs/promises';
import { inspectLocal, TrainerHub } from '../src/host/index.js';
import type { StoryboardState } from '../src/shared/types.js';

const png = encodeDeterministicPng({ width: 128, height: 128, step: 12, totalSteps: 12, seed: 10, arch: 'krea2' });
it('reads bounded headers with architecture and sidecars, skips links and fake archives', async () => {
  const dir = await makeTempDir('w3-lora-');
  for (const key of ['lora_te1_a', 'qwen', 'double_blocks']) {
    const b = Buffer.from(JSON.stringify({ [key]: {}, __metadata__: { ss_tag_frequency: JSON.stringify({ a: { hero: 20, masterpiece: 90, solo: 50, cat: 5 } }), 'modelspec.trigger_phrase': 'hat' } }));
    const n = Buffer.alloc(8);
    n.writeBigUInt64LE(BigInt(b.length));
    await writeFile(path.join(dir, key + '.safetensors'), Buffer.concat([n, b]));
  }
  await truncate(path.join(dir, 'qwen.safetensors'), 200_000_000);
  await writeFile(path.join(dir, 'qwen.civitai.info'), JSON.stringify({ trainedWords: ['cape'] }));
  await writeFile(path.join(dir, 'qwen.preview.png'), png);
  await writeFile(path.join(dir, 'bad.safetensors'), 'PK123456789');
  await symlink(dir, path.join(dir, 'link'), 'junction');
  const items = await inspectLocal([dir], 'illustrious');
  expect(items.map(i => i.detectedArch).sort()).toEqual(['flux', 'illustrious', 'krea2']);
  expect(items.find(i => i.detectedArch === 'krea2')).toMatchObject({ compatibleWithActiveArch: false, triggerWords: ['hero', 'cat', 'hat', 'cape'], previewUrl: expect.stringContaining('qwen.preview.png') });
});

it('requires human curation, verifies all ZIP members with Python zipfile', async () => {
  const dir = await makeTempDir('w3-bundle-');
  const hub = new TrainerHub({ settings: { comfySharedDir: dir, cloudTrainerApiKey: '' } });
  activeDisposers.push(() => hub.dispose());
  const { sessionId } = hub.createOrUpdateSession({ baseArch: 'illustrious', triggerWord: 'hero' });
  await hub.importDatasetImages({ sessionId, mode: 'local_drop', files: [{ filename: '人.png', dataUrl: 'data:image/png;base64,' + png.toString('base64') }] });
  await expect(hub.exportColabBundle(sessionId)).rejects.toMatchObject({ code: 'GRID_NOT_CONFIRMED' });
  await hub.confirmDatasetGrid(sessionId);
  const bundle = await hub.exportColabBundle(sessionId);
  expect(bundle.sha256).toHaveLength(64);
  execFileSync('python', ['-B', '-c', `import sys,zipfile,json,ast
with zipfile.ZipFile(sys.argv[1]) as z:
 assert z.testzip() is None
 img=next(n for n in z.namelist() if n.startswith('dataset/001_') and n.endswith('.png'))
 assert b'hero' in z.read(img[:-4]+'.txt')
 y=z.read('config/train_lora_aitoolkit.yaml')
 assert b'./dataset' in y and b'./output' in y and b':' + bytes([92]) not in y
 nb=json.loads(z.read('notebooks/ComfyScratch_LoRA_Train_Colab.ipynb'))
 src=nb['cells'][0]['source']
 ast.parse(src)
 assert nb['nbformat']==4 and 'finally:' in src and 'runtime.unassign()' in src
 assert bytes([13]) not in z.read('scripts/run_autodl_train.sh')
 assert z.read('README_CN.md')
`, bundle.localPath]);
});

it('persists tabs, enforces approval, runs serially, imports DNA and exports both targets safely', async () => {
  const dir = await makeTempDir('w3-tabs-');
  const h = createHostHarness(dir);
  activeDisposers.push(() => h.dispose());
  const request = async (route: string, body?: unknown) => invokeWebRoute(h.getRoute(), { url: '/comfy-scratch/api/storyboard/' + route, method: body ? 'POST' : 'GET', body });
  const list = async () => {
    const response = await request('list');
    expect(response.statusCode, response.bodyText).toBe(200);
    return response.json<StoryboardState>();
  };
  const first = (await list()).activeTabId;
  const second = (await request('create', { titleZh: '第二镜' })).json<StoryboardState>().activeTabId;
  expect(second).not.toBe(first);
  await request('switch', { tabId: first });
  const saved = JSON.parse(await readFile(path.join(dir, 'plugin-state', 'storyboard-tabs.json'), 'utf8'));
  expect(saved.activeTabId).toBe(first);
  expect(saved.tabs).toHaveLength(2);
  const tool = h.toolsByName.get('comfy_storyboard_manage')!;
  const listedViaTool = (await tool.execute({ action: 'list_tabs' }, { signal: new AbortController().signal })) as Record<string, unknown>;
  expect(JSON.stringify(listedViaTool)).not.toContain('"blocks"');
  expect(await tool.execute({ action: 'run_batch', userApproved: true }, { signal: new AbortController().signal })).toMatchObject({ status: 'awaiting_user_approval', accepted: false });
  expect((await request('run-batch', {})).json()).toMatchObject({ accepted: false });
  expect(h.simulator.getTelemetrySnapshot().executedSeeds).toHaveLength(0);
  const bad = (await request('create', { blank: true })).json<StoryboardState>();
  expect((await request('run-batch', { userApproved: true })).json()).toMatchObject({ accepted: false, status: 'blocked_by_guardrails' });
  await request('close', { tabId: bad.activeTabId });
  expect((await request('run-batch', { userApproved: true })).json()).toMatchObject({ accepted: true });
  const done = await waitUntil(async () => {
    const s = await list();
    expect(s.tabs.filter(t => t.status === 'running').length).toBeLessThanOrEqual(1);
    return s.tabs.every(t => t.status === 'succeeded' && t.lastGalleryEntryId && t.latestOutputUrl) && s;
  }, 30000);
  expect(h.simulator.getTelemetrySnapshot().executedSeeds).toHaveLength(2);
  const entryId = done.tabs[0]!.lastGalleryEntryId;
  for (const targetPlugin of ['bunko_illustrator', 'flow_video_director']) {
    const targetProjectDir = path.join(dir, targetPlugin);
    await mkdir(targetProjectDir);
    const args = { targetProjectDir, targetPlugin, entryId, shotSlug: 's01' };
    expect((await request('export-ecosystem', args)).json()).toMatchObject({ ok: true });
    const out = targetPlugin === 'bunko_illustrator' ? 'assets/illust/vol01/s01.png' : 'input/s01_clean_base.png';
    expect((await readFile(path.join(targetProjectDir, out))).length).toBeGreaterThan(100);
    const junction = targetProjectDir + '_link';
    await symlink(targetProjectDir, junction, 'junction');
    for (const unsafe of [junction, process.cwd(), targetProjectDir + path.sep + '..'])
      expect((await request('export-ecosystem', { ...args, targetProjectDir: unsafe })).statusCode).toBeGreaterThanOrEqual(400);
  }
  const visualDnaPath = path.join(dir, 'visual_dna.json');
  await writeFile(path.join(dir, 'ref.png'), png);
  await writeFile(visualDnaPath, JSON.stringify({
    schema_version: '1', book_id: 'a', book_title: 'book',
    art_direction: { primary_engine: 'illustrious', global_quality_tags: ['art'] },
    characters: ['a', 'b'].map(id => ({ id, name_zh: id, immutable_identity_tags: [id], outfits: { default: ['coat'] }, locked_ref_image: 'ref.png' }))
  }));
  const imported = (await request('import-visual-dna', { visualDnaPath, combineMultiCharacterRegional: true })).json<StoryboardState>();
  expect(imported).toMatchObject({ ok: true });
  const ws = imported.tabs.at(-1)!.workspace;
  expect(ws.gateMode).toBe('review_first');
  const blocks = Object.values(ws.blocks);
  expect(blocks.find(b => b.kind === 'reference_character_lock')?.params.weight).toBe(.72);
  expect(blocks.find(b => b.kind === 'regional_multi_subject')?.params.layoutMode).toBe('left_right');
}, 45000);
