import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';
import type { StoryboardState, StoryboardTab } from '../src/shared/types.js';

const stamp = '2026-01-12T00:00:00.000Z';
const auth = { 'x-ep-fixture-session': 'yes' };
const cue = [
  'TITLE "Synthetic EP"', 'FILE "never-read-synthetic.wav" WAVE',
  '  TRACK 01 AUDIO', '    TITLE "First & <cover>"', '    INDEX 01 00:00:00',
  '  TRACK 02 AUDIO', '    TITLE "Second"', '    INDEX 01 00:01:37',
].join('\r\n');
const album = JSON.stringify({
  schema: 'MuseWish/album/1', title: 'Synthetic album', sample_rate: 44_100,
  signature_sha256: 'a'.repeat(64), project_id: 'must-not-survive',
  tracks: [{ title: 'One', start_frame: 0, file: 'unavailable.wav', source_sha256: 'b'.repeat(64) },
    { title: 'Two', start_frame: 66_150, file: 'also-unavailable.wav' }],
});

it('serves D20 Host-only EP draft review and atomically appends one confirmed batch without activation or work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'd20-board-host-'));
  const stateDir = path.join(root, 'plugin-state'), shared = path.join(root, 'shared');
  await Promise.all([mkdir(stateDir), mkdir(shared)]);
  const file = path.join(stateDir, 'storyboard-tabs.json');
  const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
    workspaceId: 'ws-ep-source', gateMode: 'auto_run',
  });
  const current: StoryboardTab = {
    tabId: 'shot-ep-source', shotCode: 'original', titleZh: 'Unchanged old shot', notesZh: 'unchanged memo',
    workspace: base, status: 'draft', lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null, updatedAt: stamp,
  };
  await writeFile(file, JSON.stringify({ activeTabId: current.tabId, tabs: [current] } satisfies StoryboardState));
  let route: WebRoute | undefined;
  const tools = new Map<string, ToolDefinition>();
  const ctx = {
    webServer: {
      protocol: 'http:',
      register(value: WebRoute) { route = value; return () => { route = undefined; }; },
      getOrigin() { return null; },
    },
    connection: {
      requestRejection({ headers }: { headers: Record<string, unknown> }) {
        return headers['x-ep-fixture-session'] === 'yes' ? undefined : 401;
      },
    },
    tools: { register(def: ToolDefinition) { tools.set(def.name, def); return () => { tools.delete(def.name); }; } },
    get() { return undefined; },
    on() { return () => {}; },
    effect(fn: () => void | (() => void | Promise<void>)) { return fn() ?? (() => {}); },
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (route) void route.handler(req, res);
    else res.writeHead(503).end();
  });
  let mounted: ReturnType<typeof mountComfyScratchHost> | undefined;
  try {
    const adapter = createDshHostAdapter(ctx, {
      simulatorMode: 'rx9070xt_twin', comfySharedDir: shared, defaultGateMode: 'auto_run',
    }, { runtimeTempDir: root });
    mounted = mountComfyScratchHost({
      ...adapter,
      authorizeRequest(req) {
        const authenticated = adapter.authorizeRequest(req);
        return authenticated.ok && req.headers['x-ep-fixture-token'] === 'bridge'
          ? { ...authenticated, tokenAuthenticated: true } : authenticated;
      },
    }, { runtimeTempDir: root });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const api = baseUrl + '/comfy-scratch/api';
    const get = async (url: string) => (await fetch(api + url, { headers: auth })).json();
    const post = (url: string, body: object | string, headers: Record<string, string> = auth) => fetch(api + url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const prep = '/storyboard/album-drafts/prepare', confirm = '/storyboard/album-drafts/confirm';
    const oldWorkspace = await get('/workspace'), oldQueue = (await get('/queue')).jobs;
    const oldBoard = await get('/storyboard/list'), untouched = await readFile(file);
    expect(oldWorkspace.workspace).toMatchObject({ workspaceId: base.workspaceId, gateMode: 'auto_run' });
    const scope = { workspaceId: base.workspaceId, workspaceRevision: oldWorkspace.workspaceRevision, activeTabId: current.tabId };
    const body = { ...scope, format: 'cue', descriptorBase64: Buffer.from(cue).toString('base64') };
    const grant = (ticket: string) => ({ ticket, confirmed: true });

    expect((await post(prep, body, {})).status).toBe(401);
    expect((await post(prep, body, { ...auth, origin: 'https://not-the-workbench.invalid' })).status).toBe(403);
    expect((await post(prep, body, { ...auth, 'x-ep-fixture-token': 'bridge', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await fetch(api + prep, { headers: auth })).status).toBe(405);
    expect((await post(prep, body, { ...auth, 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post(prep, ' '.repeat(385 * 1024))).status).toBe(413);
    expect((await post(prep + '?target=elsewhere', body)).status).toBe(400);
    expect((await post(prep, { ...body, audioPath: 'unused.wav' })).status).toBe(400);
    expect((await post(prep, { ...body, descriptorBase64: Buffer.from(cue.replace('never-read-synthetic.wav', '../denied.wav')).toString('base64') })).status).toBe(400);
    expect((await post(prep, { ...body, descriptorBase64: '***not-base64' })).status).toBe(400);
    expect((await post(prep, { ...body, workspaceRevision: body.workspaceRevision + 1 })).status).toBe(409);
    expect((await post(confirm, grant('00000000-0000-0000-0000-000000000001'))).status).toBe(409);
    expect((await post('/storyboard/create_ep_drafts', { ...body, confirmed: true })).status).toBe(404);

    const tool = tools.get('comfy_storyboard_manage')!;
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool.parameters)).not.toMatch(/album-drafts|ep_draft|descriptorBase64/i);
    await expect(tool.execute({ action: 'create_ep_drafts' }, { signal: new AbortController().signal })).rejects.toThrow('未知分镜操作');

    const reviewed = await post(prep, body);
    expect(reviewed.status).toBe(200);
    expect(reviewed.headers.get('cache-control')).toBe('no-store');
    const a = await reviewed.json();
    expect(a).toMatchObject({ scope: { ...scope, existingTabs: 1 }, count: 3, remaining: 23 });
    expect(a.scope.boardRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(a.rows.map((row: { title: string }) => row.title)).toEqual(['Synthetic EP', 'First & <cover>', 'Second']);
    expect(a.rows[2]).toMatchObject({ slot: '02', offset: { ticks: 112, ticksPerSecond: 75, unit: 'cd_frame' } });
    expect((await post(confirm, { ...grant(a.ticket), confirmed: false })).status).toBe(400);
    expect((await post(confirm, { ...grant(a.ticket), targetProjectDir: 'unused' })).status).toBe(400);
    expect(await readFile(file)).toEqual(untouched);

    // Another instance updates metadata but cannot redirect the pending ticket to a different board.
    const external: StoryboardState = { activeTabId: current.tabId, tabs: [{ ...oldBoard.tabs[0], notesZh: 'external edit' }] };
    await writeFile(file, JSON.stringify(external));
    const changed = await readFile(file);
    const stale = await post(confirm, grant(a.ticket));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'E_EP_STALE' });
    expect((await post(confirm, grant(a.ticket))).status).toBe(409);
    expect(await readFile(file)).toEqual(changed);

    const otherFormat = { ...scope, format: 'album', descriptorBase64: Buffer.from(album).toString('base64') };
    const albumResponse = await post(prep, otherFormat);
    expect(albumResponse.status).toBe(200);
    const raw = await albumResponse.text();
    expect(raw).not.toMatch(/must-not-survive|unavailable\.wav|a{64}|b{64}/);
    const reviewedAlbum = JSON.parse(raw);
    expect(reviewedAlbum.rows[2].offset).toEqual({ ticks: 66_150, ticksPerSecond: 44_100, unit: 'sample_frame' });
    const parallel = await post(prep, otherFormat);
    expect(parallel.status).toBe(200);
    const parallelAlbum = await parallel.json();
    expect(parallelAlbum.scope.boardRevision).toBe(reviewedAlbum.scope.boardRevision);

    const accepted = await Promise.all([post(confirm, grant(reviewedAlbum.ticket)), post(confirm, grant(reviewedAlbum.ticket)),
      post(confirm, grant(parallelAlbum.ticket))]);
    expect(accepted.map(result => result.status).sort()).toEqual([201, 409, 409]);
    const refused = await Promise.all(accepted.filter(result => result.status !== 201).map(result => result.json()));
    expect(refused.map(item => item.code).sort()).toEqual(['E_EP_STALE', 'E_EP_TICKET']);
    const receipt = await accepted.find(result => result.status === 201)!.json();
    expect(Object.keys(receipt).sort()).toEqual(['activeTabId', 'createdTabIds', 'ok']);
    expect(receipt.createdTabIds).toHaveLength(3);
    expect(receipt.activeTabId).toBe(current.tabId);
    const visible = await get('/storyboard/list'), persisted = JSON.parse((await readFile(file, 'utf8'))) as StoryboardState;
    expect(persisted).toEqual({ activeTabId: visible.activeTabId, tabs: visible.tabs });
    expect(visible.tabs[0]).toEqual(external.tabs[0]);
    const drafts = persisted.tabs.slice(1);
    expect(drafts.map(item => item.tabId)).toEqual(receipt.createdTabIds);
    expect(drafts.map(item => item.shotCode)).toEqual(['Tab 00', 'Tab 01', 'Tab 02']);
    expect(drafts.map(item => item.titleZh)).toEqual(['Synthetic album', 'One', 'Two']);
    expect(new Set(persisted.tabs.map(item => item.workspace.workspaceId)).size).toBe(4);
    for (const item of drafts) {
      expect(item).toMatchObject({ status: 'draft', lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null });
      expect(item.workspace).toMatchObject({ gateMode: 'review_first', detachedRootIds: [] });
      expect(Object.keys(item.workspace.blocks)).toEqual([item.workspace.rootHatId]);
      expect(item.workspace.blocks[item.workspace.rootHatId]).toMatchObject({
        kind: 'hat_workflow_entry', params: { gateMode: 'review_first' }, inputs: {},
      });
    }
    expect(await get('/workspace')).toEqual(oldWorkspace);
    expect((await get('/queue')).jobs).toEqual(oldQueue);
    expect(await readdir(shared)).not.toContain('exports');
    expect(await readdir(stateDir)).not.toContain('storyboard-tabs.json.lock');
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await mounted?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
