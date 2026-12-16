import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import type { WebRoute } from '../src/dsh-ambient.js';
import { GalleryLibrary } from '../src/host/gallery-library.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import type { ScratchWorkspaceAst, StoryboardState, StoryboardTab } from '../src/shared/types.js';

const opened = '2026-01-10T12:00:00.000Z';
const fixtureHeader = { 'x-fixture-session': 'accepted' };

it('mounts D19 text export with owned galleries, exact clock, read-only outputs and stale-source refusal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'd19-export-test-'));
  const sharedA = path.join(root, 'shared-a');
  const sharedB = path.join(root, 'shared-b');
  const stateDir = path.join(root, 'plugin-state');
  await Promise.all([sharedA, sharedB, stateDir].map(directory => mkdir(directory)));
  const storyboardPath = path.join(stateDir, 'storyboard-tabs.json');
  let galleryRoot = sharedA;
  const gallery = new GalleryLibrary({ resolveSharedDir: () => galleryRoot, now: () => Date.parse(opened) });
  let route: WebRoute | undefined;
  const ctx = {
    webServer: {
      protocol: 'http:',
      register(value: WebRoute) { route = value; return () => { route = undefined; }; },
      getOrigin() { return null; },
    },
    connection: {
      requestRejection({ headers }: { headers: Record<string, unknown> }) {
        return headers['x-fixture-session'] === 'accepted' ? undefined : 401;
      },
    },
    tools: { register: () => () => {} },
    on() { return () => {}; },
    get() { return undefined; },
    effect(fn: () => void | (() => void | Promise<void>)) { return fn() ?? (() => {}); },
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (route) void route.handler(req, res);
    else res.writeHead(503).end();
  });
  let mounted: ReturnType<typeof mountComfyScratchHost> | undefined;
  let free = () => {};
  try {
    if (await gallery.getVerifiedCachedList() !== null) throw new Error('unloaded gallery must deny');
    const makeWorkspace = (workspaceId: string) => ({
      ...buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'review_first', tier: 'safe_720p' }),
      workspaceId,
    });
    const first = makeWorkspace('workspace-first'), second = makeWorkspace('workspace-second');
    const makeShot = async (tabId: string, workspace: ScratchWorkspaceAst, seed: number, titleZh: string): Promise<StoryboardTab> => {
      const lastJobId = 'job-fixture-' + seed;
      const { entry } = await gallery.recordCompletedJob({
        job: { jobId: lastJobId, arch: 'krea2', tier: 'safe_720p', seed, totalSteps: 1, finishedAt: opened },
        workspaceSnapshot: workspace,
        outputImages: [{ bytes: encodeDeterministicPng({ arch: 'krea2', width: 32, height: 24, seed, step: 1, totalSteps: 1 }) }],
      });
      return {
        tabId, workspace, shotCode: String(seed), titleZh, notesZh: 'private storyboard memo fixture',
        status: 'succeeded', lastJobId, lastGalleryEntryId: entry.entryId,
        latestOutputUrl: entry.imageUrls[0]!, updatedAt: opened,
      };
    };
    const a = await makeShot('shot-first', first, 1, '岸边');
    const b = await makeShot('shot-second', second, 2, '潮水');
    const foreignShot = { ...a, tabId: 'shot-unowned', workspace: makeWorkspace('workspace-unowned') };
    const board: StoryboardState = { activeTabId: a.tabId, tabs: [a, b, foreignShot] };
    await writeFile(storyboardPath, JSON.stringify(board), 'utf8');
    mounted = mountComfyScratchHost(createDshHostAdapter(ctx, {
      simulatorMode: 'rx9070xt_twin', comfySharedDir: sharedA, defaultGateMode: 'review_first',
    }, { runtimeTempDir: root }), { runtimeTempDir: root, galleryLibrary: gallery });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const origin = 'http://127.0.0.1:' + addr.port + '/comfy-scratch/api';
    const get = async (url: string) => (await fetch(origin + url, { headers: fixtureHeader })).json();
    const post = (url: string, body: object | string, headers: Record<string, string> = fixtureHeader) =>
      fetch(origin + url, { method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const url = '/storyboard/export-animatic';
    const workspace = await get('/workspace');
    const oldBoard = await get('/storyboard/list');
    expect(Object.keys(oldBoard).sort()).toEqual(['activeTabId', 'ok', 'tabs']);
    const persisted = await readFile(storyboardPath);
    const before = await get('/workspace');
    const queue = await get('/queue');
    expect(workspace.workspace.workspaceId).toBe(first.workspaceId);
    const request = { workspaceId: first.workspaceId, workspaceRevision: before.workspaceRevision,
      tabIds: [b.tabId, a.tabId], fps: 16, shotBeats: [6, 6],
      beatGridJson: JSON.stringify({
        schema: 'MuseWish/beat-grid/1', bpm: 120, time_sig: '6/8', duration_ms: 3000,
        impact_peaks_ms: [250, 1500], words: [{ start_ms: 250, end_ms: 500, text: '丘', reading: 'おか' }],
      }),
    };
    const authRejected = await post(url, '{fixture-malformed', {});
    expect(authRejected.status).toBe(401);
    const crossSite = await post(url, request, { ...fixtureHeader, 'sec-fetch-site': 'cross-site' });
    expect(crossSite.status).toBe(403);
    expect((await fetch(origin + url, { headers: fixtureHeader })).status).toBe(405);
    expect((await post(url, request, { ...fixtureHeader, 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post(url, ' '.repeat(513 * 1024))).status).toBe(413);
    const malformed = await post(url, '{fixture-malformed');
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain('fixture-malformed');
    expect((await post(url + '?output=fixture', request)).status).toBe(400);
    for (const patch of [{ frameId: a.lastGalleryEntryId }, { targetProjectDir: 'fixture-destination' },
      { audioPath: 'fixture-sound.wav' }, { tabIds: [a.tabId, a.tabId] }]) {
      expect((await post(url, { ...request, ...patch })).status).toBe(400);
    }
    expect((await post(url, { ...request, workspaceRevision: before.workspaceRevision + 1 })).status).toBe(409);
    expect((await post(url, { ...request, workspaceId: second.workspaceId })).status).toBe(409);
    expect((await post(url, { ...request, tabIds: ['shot-absent'] })).status).toBe(409);
    expect((await post(url, { ...request, tabIds: [foreignShot.tabId] })).status).toBe(409);
    const exported = await post(url, request);
    expect(exported.status).toBe(200);
    expect(exported.headers.get('cache-control')).toBe('no-store');
    expect(exported.headers.get('x-content-type-options')).toBe('nosniff');
    const raw = await exported.text();
    const envelope = JSON.parse(raw);
    expect(Object.keys(envelope).sort()).toEqual(['files', 'ok']);
    expect(Object.keys(envelope.files)).toEqual(['animatic.json', 'timeline.json', 'timeline.srt', 'timeline.csv']);
    const manifest = JSON.parse(envelope.files['animatic.json']);
    expect(manifest.clock).toMatchObject({ bpm: 120, timeSignature: '6/8', beatUnitMs: 250, durationMs: 3000 });
    expect(manifest.shots.map((s: { tabId: string; frameId: string; startMs: number }) => [s.tabId, s.frameId, s.startMs]))
      .toEqual([[b.tabId,b.lastGalleryEntryId,0],[a.tabId,a.lastGalleryEntryId,1500]]);
    expect(manifest.events.words[0]).toMatchObject({ text: '丘', reading: 'おか' });
    expect(envelope.files['timeline.srt']).toContain('00:00:01,500 --> 00:00:03,000');
    expect(JSON.parse(envelope.files['timeline.json'])[0]).toMatchObject({tabId:b.tabId, startSec:0, endSec:1.5});
    expect(envelope.files['timeline.csv']).toContain('潮水');
    expect(raw).not.toContain('private storyboard memo fixture');
    expect(raw).not.toContain('/api/media/');
    expect(raw).not.toContain(root);
    expect(await readFile(storyboardPath)).toEqual(persisted);
    expect(await get('/workspace')).toEqual(before);
    expect((await get('/queue')).jobs).toEqual(queue.jobs);
    expect(await readdir(sharedA)).not.toContain('exports');

    galleryRoot = sharedB;
    expect((await post(url, request)).status).toBe(409);
    expect(await readdir(sharedB)).toEqual([]);
    galleryRoot = sharedA;
    expect((await post(url, request)).status).toBe(200);

    const readGallery = gallery.getVerifiedCachedList.bind(gallery);
    let entered!: () => void;
    const enteredRead = new Promise<void>(resolve => { entered = resolve; });
    const waitForSwitch = new Promise<void>(resolve => { free = resolve; });
    const gate = vi.spyOn(gallery, 'getVerifiedCachedList').mockImplementationOnce(async () => {
      entered();
      await waitForSwitch;
      return readGallery();
    });
    const during = post(url, request);
    await Promise.race([enteredRead, during.then(() => { throw new Error('export did not wait for the gallery proof'); })]);
    expect((await post('/storyboard/switch', { tabId: b.tabId })).status).toBe(200);
    free();
    const stale = await during;
    gate.mockRestore();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, code: 'E_ANIMATIC_STALE' });
    expect((await get('/queue')).jobs).toEqual(queue.jobs);
  } finally {
    free();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await mounted?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
