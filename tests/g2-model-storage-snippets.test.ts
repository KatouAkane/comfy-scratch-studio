import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir, utimes, realpath } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
  type HostCapabilities,
} from '../src/shared/index.js';
import {
  createFileBackedHostStorageAdapter,
  mountComfyScratchHost,
  type ComfyAgentToolDefinition,
  type ComfyHostAdapter,
} from '../src/host/index.js';
import { ModelStorage } from '../src/host/mount/model-storage.js';
import { PromptSnippetStore } from '../src/host/prompt-snippet-store.js';
import { findPromptConflicts, removePromptConflictToken } from '../src/shared/prompt-snippets.js';

interface MockResCapture {
  statusCode: number;
  headers: Record<string, string>;
  chunks: string[];
  writableEnded: boolean;
  setHeader(key: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(chunk?: string): void;
}

function createMockResponse(): MockResCapture {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk) {
      this.chunks.push(chunk);
      return true;
    },
    end(chunk?: string) {
      if (chunk) this.chunks.push(chunk);
      this.writableEnded = true;
    },
  };
}

function createMockRequest(
  method: string,
  url: string,
  headers: IncomingHttpHeaders = {},
  body?: unknown,
): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.method = method;
  emitter.url = url;
  emitter.headers = headers;
  const serialized = body === undefined ? '' : JSON.stringify(body);
  (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (serialized.length > 0) {
      yield Buffer.from(serialized, 'utf8');
    }
  };
  return emitter;
}

const AGY_CAPABILITIES: HostCapabilities = {
  platform: 'agy_mcp',
  showBuiltinSettingsTab: true,
  supportsNativeFloat: false,
  supportsBrowserPopout: true,
  supportsChatBridge: true,
};

function createStandaloneMockAdapter(options: {
  readonly stateDir: string;
  readonly fallbackSharedDir: string;
  readonly expectedToken: string;
  readonly capabilities?: HostCapabilities;
  readonly popoutUrl?: string | null;
}) {
  let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
  let registeredPrefix: string | null = null;
  let registeredTools: readonly ComfyAgentToolDefinition[] = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];

  const storage = createFileBackedHostStorageAdapter({
    stateDir: options.stateDir,
    fallbackSharedDir: options.fallbackSharedDir,
    persistState: true,
  });

  const adapter: ComfyHostAdapter = {
    capabilities: options.capabilities ?? AGY_CAPABILITIES,
    storage,
    registerHttpPrefix(prefix, handler) {
      registeredPrefix = prefix;
      routeHandler = handler;
      return () => {
        routeHandler = null;
      };
    },
    registerAgentTools(definitions) {
      registeredTools = [...definitions];
      return () => {
        registeredTools = [];
      };
    },
    authorizeRequest(req) {
      const headerToken = req.headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER];
      const tokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const queryToken = urlObj.searchParams.get('token');
      if (tokenStr === options.expectedToken || queryToken === options.expectedToken) {
        return { ok: true, tokenAuthenticated: true };
      }
      return { ok: false, status: 401, reason: 'Invalid session token' };
    },
    buildPopoutStageUrl() {
      return {
        url: options.popoutUrl ?? `http://127.0.0.1:54321/comfy-scratch/stage?token=${options.expectedToken}`,
        reason: '已就绪 AGY 本地环回桥独立预览窗。',
      };
    },
    onDispose(fn) {
      disposeHooks.push(fn);
    },
  };

  return {
    adapter,
    getPrefix: () => registeredPrefix,
    getHandler: () => routeHandler,
    getTools: () => registeredTools,
    runDisposeHooks: async () => {
      for (const fn of disposeHooks) {
        await fn();
      }
    },
  };
}

const roots: string[] = [];
async function temp(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g2-local-library-')));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const sample = { kind: 'style', labelZh: '柔光', chinese: '柔光', english: 'soft lighting' };

describe('G2: local prompt library', () => {
  it('highlights only genuine opposite axes and removes only the chosen current token', () => {
    const text = 'front_view, (back view:1.1), 仰拍, soft light, 硬光';
    const conflicts = findPromptConflicts(text);
    expect(conflicts.map(x => x.group)).toEqual(['view', 'light']);
    const selected = conflicts[0]!.tokens[1]!;
    expect(removePromptConflictToken(text, selected)).toEqual('front_view, 仰拍, soft light, 硬光');
    expect(removePromptConflictToken(' ' + text, selected)).toEqual(' ' + text);
    expect(findPromptConflicts('from above, front view, (soft light, hard light:1.1)')).toEqual([]);
    expect(findPromptConflicts('照片级写实，flat_vector')).toHaveLength(1);
  });

  it('retains complete tokens but never edits a token cut by the scan budget', () => {
    const begin = 'soft light, ';
    const suffix = 'hard light';
    const bounded = begin + ' '.repeat(32_768 - begin.length - suffix.length) + suffix;
    const hit = findPromptConflicts(bounded)[0]!;
    expect(hit.group).toBe('light');
    const longer = bounded + ' photography';
    expect(findPromptConflicts(longer)).toEqual([]);
    expect(removePromptConflictToken(longer, hit.tokens[1]!)).toEqual(longer);
    expect(findPromptConflicts('front view, back view, ' + longer)[0]?.group).toBe('view');
  });

  it('serializes two mounts and refuses to replace a malformed store', async () => {
    const shared = await temp();
    const first = new PromptSnippetStore(() => shared);
    const second = new PromptSnippetStore(() => shared);
    await Promise.all([first.save(sample), second.save({ ...sample, labelZh: '光影' })]);
    expect(await first.list()).toHaveLength(2);
    const file = path.join(shared, 'templates', 'prompt-snippets.json');
    await writeFile(file, 'not a library');
    await expect(first.save(sample)).rejects.toMatchObject({ code: 'E_SNIPPET_STORE_CORRUPT' });
    expect(await readFile(file, 'utf8')).toEqual('not a library');
  });
});

describe('G2: local model ledger', () => {
  it('uses both roots, hashes equal-size candidates and does not infer a duplicate from size alone', async () => {
    const shared = await temp(), installation = await temp();
    for (const root of [shared, installation]) await mkdir(path.join(root, 'models', 'loras'), { recursive: true });
    await writeFile(path.join(shared, 'models/loras/a.safetensors'), 'abc');
    await writeFile(path.join(installation, 'models/loras/b.safetensors'), 'abc');
    await writeFile(path.join(installation, 'models/loras/c.safetensors'), 'def');
    const index = new ModelStorage({ roots: () => ({ shared, installation }), busy: () => false, referenced: () => false });
    const scan = await index.scan();
    expect(scan.totalBytes).toBe(9);
    expect(scan.byCategory.loras).toBe(9);
    expect(scan.entries.filter(e => e.status === 'duplicate')).toHaveLength(1);
    expect(scan.entries.find(e => e.status === 'duplicate')?.action).toBeNull();
    expect(JSON.stringify(scan)).not.toContain(shared);
    const candidate = scan.entries.find(e => e.action === 'archive')!;
    const plan = await index.prepare('archive', [candidate.id]);
    await expect(index.commit(plan.ticket, true)).rejects.toThrow();
    expect(await readdir(path.join(shared, 'models/loras'))).toEqual(['a.safetensors']);
    expect((await readdir(path.join(installation, 'models/loras'))).sort()).toEqual(['b.safetensors', 'c.safetensors']);
  });

  it('archives a verified tensor without removing the source or displacing an existing target', async () => {
    const shared = await temp(), installation = await temp();
    await mkdir(path.join(shared, 'models'));
    await mkdir(path.join(installation, 'models', 'loras'), { recursive: true });
    const source = path.join(installation, 'models/loras/detail.safetensors');
    const target = path.join(shared, 'models/loras/detail.safetensors');
    const header = Buffer.from(JSON.stringify({ tensor: { dtype: 'F32', shape: [8192], data_offsets: [0, 32768] } }));
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(header.length));
    const tensor = Buffer.concat([len, header, Buffer.alloc(32768)]);
    await writeFile(source, tensor);
    const index = new ModelStorage({ roots: () => ({ shared, installation }), busy: () => false, referenced: () => false });
    const entry = (await index.scan()).entries[0]!;
    const plan = await index.prepare('archive', [entry.id]);
    const stale = await index.prepare('archive', [entry.id]);
    expect(await index.commit(plan.ticket, true)).toEqual({ affected: [entry.id], bytes: tensor.length });
    expect(Buffer.compare(await readFile(target), tensor)).toBe(0);
    await expect(index.commit(stale.ticket, true)).rejects.toThrow();
    expect(Buffer.compare(await readFile(source), tensor)).toBe(0);
    expect(Buffer.compare(await readFile(target), tensor)).toBe(0);
  });

  it('retains fresh, referenced, resumable and busy data; retires stale partials once after explicit confirmation', async () => {
    const shared = await temp();
    const folder = path.join(shared, 'models', 'checkpoints');
    await mkdir(folder, { recursive: true });
    const stale = path.join(folder, 'old.gguf.part');
    const now = Date.now();
    let busy = false;
    for (const name of ['old.gguf.part', 'referenced.gguf.part', 'new.gguf.part', 'resume.gguf.part', 'resume.gguf.part.meta.json']) {
      const file = path.join(folder, name);
      await writeFile(file, 'partial');
      if (!name.startsWith('new')) await utimes(file, new Date(0), new Date(0));
    }
    const index = new ModelStorage({ roots: () => ({ shared }), busy: () => busy,
      referenced: name => name.startsWith('referenced'), now: () => now });
    const candidates = (await index.scan()).entries.filter(e => e.action === 'cleanup');
    expect(candidates.map(e => e.relativePath)).toEqual(['checkpoints/old.gguf.part']);
    const review = () => index.prepare('cleanup', [candidates[0]!.id]);
    const first = await review();
    busy = true;
    await expect(index.commit(first.ticket, true)).rejects.toMatchObject({ code: 'E_STORAGE_CHANGED' });
    busy = false;
    await expect(index.commit(first.ticket, true)).rejects.toMatchObject({ code: 'E_STORAGE_CONFIRMATION' });
    const second = await review();
    await expect(index.commit(second.ticket, false)).rejects.toMatchObject({ code: 'E_STORAGE_CONFIRMATION' });
    expect(await readFile(stale, 'utf8')).toEqual('partial');
    expect((await index.commit(second.ticket, true)).bytes).toBe(7);
    await expect(index.commit(second.ticket, true)).rejects.toMatchObject({ code: 'E_STORAGE_CONFIRMATION' });
    expect((await readdir(folder)).sort()).toEqual(['new.gguf.part', 'referenced.gguf.part', 'resume.gguf.part', 'resume.gguf.part.meta.json']);
  });

  it('requires an unexpired, unchanged file identity and stable root', async () => {
    let shared = await temp();
    const folder = path.join(shared, 'models');
    await mkdir(folder);
    const file = path.join(folder, 'a.safetensors.part');
    await writeFile(file, 'temporary');
    await utimes(file, new Date(0), new Date(0));
    let now = Date.now();
    const index = new ModelStorage({ roots: () => ({ shared }), busy: () => false, referenced: () => false, now: () => now });
    const target = (await index.scan()).entries[0]!;
    const review = () => index.prepare('cleanup', [target.id]);
    const expired = await review();
    now = expired.expiresAt;
    await expect(index.commit(expired.ticket, true)).rejects.toThrow();
    const old = await review();
    const original = shared;
    shared = await temp();
    await expect(index.commit(old.ticket, true)).rejects.toThrow();
    shared = original;
    const changed = await review();
    await writeFile(file, 'new bytes');
    await expect(index.commit(changed.ticket, true)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('new bytes');
  });
});

it('mounts the local library behind host authorization and the existing twelve tools', async () => {
  const root = await temp();
  const expectedToken = 'test-only';
  const harness = createStandaloneMockAdapter({ stateDir: path.join(root, 'state'),
    fallbackSharedDir: path.join(root, 'shared'), expectedToken });
  const shared = path.join(root, 'shared');
  await mkdir(path.join(shared, 'models'), { recursive: true });
  await harness.adapter.storage.writeSettingsPatch({ comfySharedDir: shared, simulatorMode: 'rx9070xt_twin' });
  const mounted = mountComfyScratchHost(harness.adapter, { runtimeTempDir: path.join(root, 'runtime') });
  const request = async (key: string, body: unknown, authorized = true) => {
    const res = createMockResponse();
    const headers = authorized ? { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: expectedToken } : {};
    await harness.getHandler()!(createMockRequest('POST', '/comfy-scratch/api/' + key, headers, body),
      res as unknown as ServerResponse);
    return { status: res.statusCode, body: JSON.parse(res.chunks.join('')) };
  };
  try {
    expect(harness.getTools()).toHaveLength(12);
    expect((await request('presets/snippets/save', sample, false)).status).toBe(401);
    expect((await request('presets/snippets/list', {})).body.snippets).toEqual([]);
    const saved = (await request('presets/snippets/save', sample)).body.snippet;
    expect(saved).toMatchObject(sample);
    const exec = { signal: new AbortController().signal };
    const ajv = new AjvJsonSchemaValidator();
    const checked = async (tool: ComfyAgentToolDefinition, params: Record<string, unknown>) => {
      expect(ajv.getValidator(tool.parameters)(params).valid).toBe(true);
      const response = await tool.execute(params, exec);
      expect(ajv.getValidator(tool.output.schema)(response).valid).toBe(true);
      const json = JSON.stringify(response);
      expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(512 * 1024);
      expect(json).not.toContain(root);
      expect(json).not.toContain(expectedToken);
      const blocks = tool.output.render(params, response);
      expect(blocks).toMatchObject([{ type: 'text', text: expect.stringMatching(/词条|提示词收藏|本地盘点/u) }]);
      return response;
    };
    const presets = harness.getTools().find(t => t.name === 'comfy_preset_manage')!;
    expect(await checked(presets, { action: 'list_prompt_snippets' })).toMatchObject({ ok: true, snippets: [saved] });
    const edit = { ...sample, id: saved.id, labelZh: '灯光' };
    expect(await checked(presets, { action: 'save_prompt_snippet', ...edit })).toMatchObject({ ok: true, snippet: edit });
    expect((await request('presets/snippets/delete', { id: saved.id })).body.deleted).toBe(true);
    expect(await checked(presets, { action: 'delete_prompt_snippet', id: saved.id })).toMatchObject({ ok: true, deleted: false });
    expect((await request('env/storage/scan', {}, false)).status).toBe(401);
    const orphan = path.join(shared, 'models', 'expired.gguf.part.meta.json');
    await writeFile(orphan, '{}');
    await utimes(orphan, new Date(0), new Date(0));
    const scan = await request('env/storage/scan', {});
    expect(scan.body).toMatchObject({ ok: true, totalBytes: 2, entries: [{ status: 'orphan', action: 'cleanup' }] });
    const ids = [scan.body.entries[0].id];
    const prepare = await request('env/storage/prepare', { operation: 'cleanup', ids });
    expect(prepare.body).toMatchObject({ ok: true, totalBytes: 2 });
    const ticket = prepare.body.ticket;
    expect((await request('env/storage/commit', { ticket, confirmed: true }, false)).status).toBe(401);
    expect((await request('env/storage/commit', { ticket })).status).toBe(403);
    expect(await readFile(orphan, 'utf8')).toBe('{}');
    expect((await request('env/storage/commit', { ticket, confirmed: true })).body)
      .toMatchObject({ ok: true, affected: ids, bytes: 2 });
    expect((await request('env/storage/commit', { ticket, confirmed: true })).status).toBe(403);
    expect((await request('env/storage/scan', {})).body.entries).toEqual([]);
    const env = harness.getTools().find(t => t.name === 'comfy_env_setup')!;
    expect(await checked(env, { action: 'scan_model_storage' })).toMatchObject({ ok: true, totalBytes: 0 });
    expect(await checked(env, { action: 'cleanup_model_artifacts' }))
      .toMatchObject({ ok: true, started: false, autoRunExemptBlocked: true });
  } finally { await mounted.dispose(); }
});
