import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { buildPresetWorkspaceAst, type ScratchWorkspaceAst, type StoryboardState, type StoryboardTab } from '../src/shared/index.js';
import { importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const auth = { 'x-cspack-fixture-session': 'yes' };
const stamp = '2026-01-12T00:00:00.000Z';
const filename = 'attachment; filename="workspace.cspack.zip"';

function shot(tabId: string, workspace: ScratchWorkspaceAst): StoryboardTab {
  return { tabId, workspace, shotCode: tabId, titleZh: 'Synthetic shot', notesZh: 'Not in the package',
    status: 'draft', lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null, updatedAt: stamp };
}

// Independent byte inspection of the exact successful fixture, not an archive reader for user input.
function opened(bytes: Buffer) {
  const e = bytes.length - 22;
  expect(bytes.readUInt32LE(e)).toBe(0x06054b50);
  expect(bytes.readUInt16LE(e + 10)).toBe(2);
  let pos = 0, center = bytes.readUInt32LE(e + 16);
  const files = ['manifest.json', 'recipes/01.csrecipe'].map(name => {
    expect(bytes.readUInt32LE(pos)).toBe(0x04034b50);
    expect(bytes.readUInt16LE(pos + 8)).toBe(0);
    expect(bytes.readUInt16LE(pos + 28)).toBe(0);
    expect(bytes.readUInt32LE(center)).toBe(0x02014b50);
    expect(bytes.readUInt32LE(center + 42)).toBe(pos);
    const length = bytes.readUInt16LE(pos + 26);
    expect(length).toBe(name.length);
    expect(bytes.toString('ascii', pos + 30, pos + 30 + length)).toBe(name);
    expect(bytes.toString('ascii', center + 46, center + 46 + length)).toBe(name);
    const size = bytes.readUInt32LE(pos + 22);
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(512 * 1024);
    const crc32 = bytes.readUInt32LE(pos + 14);
    expect(bytes.readUInt32LE(center + 16)).toBe(crc32);
    const data = bytes.subarray(pos + 30 + length, pos + 30 + length + size);
    expect(data.length).toBe(size);
    pos += 30 + length + size;
    center += 46 + length;
    return { name, data, crc32 };
  });
  expect(pos).toBe(bytes.readUInt32LE(e + 16));
  expect(center).toBe(e);
  return { manifest: JSON.parse(files[0]!.data.toString('utf8')), recipe: files[1]! };
}

it('exports the authorized current editor once, as a real sealed ZIP with a review-first recipe and no state changes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'd20-cspack-host-'));
  const shared = path.join(root, 'shared'), boardDir = path.join(shared, 'plugin-state');
  const boardFile = path.join(boardDir, 'storyboard-tabs.json');
  const preset = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
    workspaceId: 'synthetic-current', gateMode: 'auto_run', subjectPrompt: '蓝色纸船',
  });
  const other = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
    workspaceId: 'synthetic-other', gateMode: 'auto_run', subjectPrompt: '绿色风筝',
  });
  const board: StoryboardState = { activeTabId: 'current-shot',
    tabs: [shot('current-shot', preset), shot('other-shot', other)] };
  let route: WebRoute | undefined;
  let mounted: ReturnType<typeof mountComfyScratchHost> | undefined;
  const tools = new Map<string, ToolDefinition>();
  const ctx = {
    webServer: {
      protocol: 'http:',
      register(value: WebRoute) { route = value; return () => { route = undefined; }; },
      getOrigin() { return null; },
    },
    connection: {
      requestRejection({ headers }: { headers: Record<string, unknown> }) {
        return headers['x-cspack-fixture-session'] === 'yes' ? undefined : 401;
      },
    },
    tools: { register(def: ToolDefinition) { tools.set(def.name, def); return () => { tools.delete(def.name); }; } },
    get() { return undefined; }, on() { return () => {}; },
    effect(fn: () => void | (() => void | Promise<void>)) { return fn() ?? (() => {}); },
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (route) void route.handler(req, res);
    else res.writeHead(503).end();
  });
  try {
    await mkdir(boardDir, { recursive: true });
    await writeFile(boardFile, JSON.stringify(board));
    const adapter = createDshHostAdapter(ctx, {
      simulatorMode: 'rx9070xt_twin', comfySharedDir: shared, defaultGateMode: 'auto_run',
    }, { runtimeTempDir: root });
    mounted = mountComfyScratchHost({
      ...adapter,
      // Disable unrelated debounced editor autosave while testing distinct in-memory and saved-board views.
      storage: { ...adapter.storage, persistState: false },
      authorizeRequest(req) {
        const result = adapter.authorizeRequest(req);
        return result.ok && req.headers['x-cspack-fixture-token'] === 'bridge'
          ? { ...result, tokenAuthenticated: true } : result;
      },
    }, { runtimeTempDir: root });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const api = origin + '/comfy-scratch/api';
    const get = async (p: string) => (await fetch(api + p, { headers: auth })).json();
    const send = (p: string, body: object | string, headers: Record<string, string> = auth, method = 'POST') =>
      fetch(api + p, { method, headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body) });
    const prepare = '/storyboard/recipe-pack/prepare', confirm = '/storyboard/recipe-pack/confirm';
    const grant = (ticket: string) => ({ ticket, confirmed: true });
    expect((await get('/storyboard/list')).activeTabId).toBe('current-shot');
    const initial = await get('/workspace');
    expect(initial.workspace.title).toBe(preset.title);
    const put = await send('/workspace', {
      workspace: { ...initial.workspace, title: '当前编辑 纸船' }, baseRevision: initial.workspaceRevision,
    }, auth, 'PUT');
    expect(put.status).toBe(200);
    const authority = await get('/workspace');
    expect(authority.workspace.gateMode).toBe('auto_run');
    expect(authority.workspace.title).toBe('当前编辑 纸船');
    const scope = { workspaceId: 'synthetic-current', workspaceRevision: authority.workspaceRevision,
      activeTabId: 'current-shot' };
    const beforeBoard = await readFile(boardFile);
    expect(JSON.parse(beforeBoard.toString()).tabs[0].workspace.title).toBe(preset.title);
    const beforeQueue = (await get('/queue')).jobs;
    const beforeFiles = [await readdir(boardDir), await readdir(shared)];

    expect((await send(prepare, scope, {})).status).toBe(401);
    expect((await send(prepare, scope, { ...auth, origin: 'https://other.invalid' })).status).toBe(403);
    expect((await send(prepare, scope, {
      ...auth, 'x-cspack-fixture-token': 'bridge', 'sec-fetch-site': 'same-site',
    })).status).toBe(403);
    expect((await fetch(api + prepare, { headers: auth })).status).toBe(405);
    expect((await send(prepare, scope, { ...auth, 'content-type': 'text/plain' })).status).toBe(415);
    expect((await send(prepare, ' '.repeat(1025))).status).toBe(413);
    expect((await send(prepare + '?scope=alternate', scope)).status).toBe(400);
    expect((await send(prepare, { ...scope, workspace: { title: 'unused' } })).status).toBe(400);
    expect((await send(prepare, { ...scope, targetProjectDir: 'unused' })).status).toBe(400);
    expect((await send(prepare, { ...scope, workspaceRevision: scope.workspaceRevision - 1 })).status).toBe(409);
    expect((await send(prepare, { ...scope, workspaceId: 'synthetic-other', activeTabId: 'other-shot' })).status).toBe(409);
    expect((await send(prepare, { ...scope, activeTabId: 'other-shot' })).status).toBe(409);
    expect((await send(confirm, scope)).status).toBe(400);
    expect((await send('/storyboard/export-recipe-pack', scope)).status).toBe(404);
    const tool = tools.get('comfy_storyboard_manage')!;
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool.parameters)).not.toMatch(/recipe.pack|cspack/iu);

    const preview = async () => {
      const now = Date.now();
      const response = await send(prepare, scope, { ...auth, origin });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-disposition')).toBeNull();
      const r = await response.json();
      expect(r).toEqual({ ok: true, scope, count: 1, ticket: expect.any(String), expiresAt: expect.any(Number) });
      expect(r.expiresAt).toBeGreaterThan(now);
      expect(r.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
      return r.ticket as string;
    };
    const ticket = await preview();
    expect((await send(confirm, grant(ticket), {})).status).toBe(401);
    expect((await send(confirm, grant(ticket), {
      ...auth, 'x-cspack-fixture-token': 'bridge', origin: 'https://other.invalid',
    })).status).toBe(403);
    expect((await send(confirm, { ticket, confirmed: false })).status).toBe(400);
    expect((await send(confirm, { ...grant(ticket), filename: 'other.zip' })).status).toBe(400);
    const both = await Promise.all([send(confirm, grant(ticket)), send(confirm, grant(ticket))]);
    expect(both.map(x => x.status).sort()).toEqual([200, 409]);
    const success = both.find(x => x.status === 200)!;
    expect(success.headers.get('content-type')).toBe('application/zip');
    expect(success.headers.get('content-disposition')).toBe(filename);
    expect(success.headers.get('cache-control')).toBe('no-store');
    expect(success.headers.get('x-content-type-options')).toBe('nosniff');
    const data = Buffer.from(await success.arrayBuffer());
    expect(data.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(success.headers.get('content-length')).toBe(String(data.length));
    expect(success.headers.get('x-cspack-sha256')).toBe(sha(data));
    const { manifest, recipe } = opened(data);
    const parsed = importCsrecipeJson(recipe.data.toString('utf8'));
    expect(parsed.workspace).toMatchObject({ workspaceId: scope.workspaceId, title: '当前编辑 纸船', gateMode: 'review_first' });
    expect(parsed.workspace.blocks[parsed.workspace.rootHatId]!.params.gateMode).toBe('review_first');
    expect(parsed.workspace.blocks.prompt_pos_1!.params.text).toContain('蓝色纸船');
    expect(manifest).toEqual({ format: 'comfy-scratch-pack', schemaVersion: 1, recipes: [{
      name: recipe.name, bytes: recipe.data.length, crc32: recipe.crc32,
      sha256: sha(recipe.data), sourceSha256: sha(JSON.stringify(authority.workspace)),
    }] });
    expect(await get('/workspace')).toEqual(authority);
    expect((await get('/queue')).jobs).toEqual(beforeQueue);
    expect((await readFile(boardFile)).equals(beforeBoard)).toBe(true);
    expect([await readdir(boardDir), await readdir(shared)]).toEqual(beforeFiles);

    const expired = await preview();
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
    try { expect((await send(confirm, grant(expired))).status).toBe(409); }
    finally { clock.mockRestore(); }
    expect((await send(confirm, grant(expired))).status).toBe(409);

    const boardChanged = await preview();
    expect((await send('/storyboard/update-meta', { tabId: 'current-shot', notesZh: 'New synthetic note' })).status).toBe(200);
    expect((await get('/workspace')).workspaceRevision).toBe(scope.workspaceRevision);
    const stale = await send(confirm, grant(boardChanged));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe('E_CSPACK_STALE');

    const gateChanged = await preview();
    expect((await send('/workspace/gate-mode', { gateMode: 'review_first', baseRevision: scope.workspaceRevision })).status).toBe(200);
    expect((await send(confirm, grant(gateChanged))).status).toBe(409);
    const next = await get('/workspace');
    const update = await send('/workspace', {
      workspace: { ...next.workspace, title: 'Album / diagram' }, baseRevision: next.workspaceRevision,
    }, auth, 'PUT');
    expect(update.status).toBe(200);
    const unsupported = await update.json();
    const denied = await send(prepare, { ...scope, workspaceRevision: unsupported.workspaceRevision });
    expect(denied.status).toBe(409);
    expect((await denied.json()).code).toBe('E_CSPACK_INELIGIBLE');
    expect((await get('/workspace')).workspace.title).toBe('Album / diagram');
    expect((await get('/queue')).jobs).toEqual(beforeQueue);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await mounted?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
