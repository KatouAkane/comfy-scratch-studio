import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { StudioStore } from '../src/client/store/studio-store.js';
import { buildPresetWorkspaceAst, inspectAndSanitizeWildWorkflow } from '../src/compiler/index.js';
import type { WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, GalleryLibrary, mountComfyScratchHost, writeFileAtomicallyWithinRealRoot } from '../src/host/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

let sandbox: string;
let root: string;
let gallery: string;
let index: string;
let recipes: string;
beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), 'scratch-gallery-v2-'));
  root = path.join(sandbox, 'shared');
  await mkdir(root);
  gallery = path.join(root, 'gallery');
  index = path.join(gallery, 'gallery-index.json');
  recipes = path.join(gallery, 'recipes');
});
afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
});

const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'review_first' });
const png = encodeDeterministicPng({ arch: 'krea2', width: 32, height: 32, seed: 99, step: 12, totalSteps: 12 });
const record = {
  job: {
    jobId: 'latest', workspaceId: ws.workspaceId, arch: 'krea2', tier: 'balanced_864p',
    seed: 99, status: 'succeeded', progressStep: 12, totalSteps: 12, outputImageUrls: [],
    retryForbiddenSameSeed: false, createdAt: new Date().toISOString(),
  },
  workspaceSnapshot: ws,
  outputImages: [{ bytes: png }],
} as const;

function mount(lib: GalleryLibrary) {
  let route: WebRoute;
  const deps = { galleryLibrary: lib, runtimeTempDir: sandbox, dshHome: sandbox };
  const adapter = createDshHostAdapter({
    webServer: { register(r: WebRoute) { route = r; return () => {}; } },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
    effect: () => {}, on: () => () => {},
  } as never, { simulatorMode: 'rx9070xt_twin', comfySharedDir: root }, deps);
  const host = mountComfyScratchHost(adapter, deps);
  const frames: string[] = [];
  async function request(endpoint: string, body?: unknown) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as unknown as IncomingMessage;
    req.headers = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    req.method = body ? 'POST' : 'GET';
    req.url = '/comfy-scratch/api/' + endpoint;
    let text = '';
    const res = {
      setHeader() {}, end(chunk?: string) { text += chunk ?? ''; },
      write(frame: string) { frames.push(frame); return true; },
    } as unknown as ServerResponse;
    await route.handler(req, res);
    expect(res.statusCode, text.slice(0, 200)).toBe(200);
    return text ? JSON.parse(text) : null;
  }
  return { host, request, frames };
}

it('migrates 200 v1 entries under lock, streams summaries and restores a selected recipe through the host', async () => {
  const lib = new GalleryLibrary({
    resolveSharedDir: () => root,
    async persistFileAtomically(params) {
      if (params.targetPath === index) {
        expect(JSON.parse(await readFile(index + '.lock', 'utf8')).pid).toBe(process.pid);
      }
      return writeFileAtomicallyWithinRealRoot(params);
    },
  });
  const { entry } = await lib.recordCompletedJob(record);
  const entries = Array.from({ length: 200 }, (_, i) => ({
    ...entry, entryId: 'legacy_' + i, jobId: 'legacy_job_' + i,
    imageUrls: ['comfy-scratch/api/media/view?type=gallery&filename=legacy_' + i + '_0.png'],
    workspaceSnapshot: { ...ws, workspaceId: 'workspace_' + i }, workspaceId: undefined,
  }));
  await rm(path.join(recipes, entry.entryId + '.json'));
  const v1 = JSON.stringify({ schemaVersion: 1, entries, updatedAt: ws.updatedAt });
  await writeFile(index, v1);
  const light = await lib.listEntries();
  expect(light[5]?.workspaceId).toBe('workspace_5');
  expect(JSON.stringify(light)).not.toContain('workspaceSnapshot');
  expect(await readFile(index, 'utf8')).toEqual(v1);
  await lib.setStarred('legacy_199', true);
  const bytes = await readFile(index);
  expect(bytes.length).toBeLessThan(80_000);
  expect(JSON.parse(bytes.toString()).schemaVersion).toBe(2);
  expect(bytes.toString()).not.toContain('workspaceSnapshot');
  expect(await readdir(recipes)).toHaveLength(200);
  const fresh = new GalleryLibrary({ resolveSharedDir: () => root });
  const full = await fresh.listEntries({ includeSnapshots: true });
  expect(full.map(e => e.workspaceSnapshot)).toEqual(entries.map(e => e.workspaceSnapshot));
  const { request, frames, host } = mount(fresh);
  const store = new StudioStore({ transport: {
    restoreGalleryEntry: body => request('gallery/restore', body),
    setWorkspaceGateMode: body => request('workspace/gate-mode', body),
  } });
  try {
    const list = await request('gallery/list');
    expect(list.entries).toHaveLength(200);
    expect(JSON.stringify(list)).not.toContain('workspaceSnapshot');
    const id = 'legacy_5';
    expect((await request('gallery/recipe?entryId=' + id)).entry.workspaceSnapshot).toEqual(entries[5]!.workspaceSnapshot);
    expect((await request('gallery/list?includeSnapshots=1&starredOnly=1')).entries[0].workspaceSnapshot).toBeTruthy();
    await request('events');
    const snapshot = JSON.parse(frames[0]!.split('data: ')[1]!);
    expect(snapshot.type).toBe('snapshot');
    expect(snapshot.payload.galleryEntries).toHaveLength(200);
    expect(frames[0]).not.toContain('workspaceSnapshot');
    console.info('200 entries / bytes', { v1: Buffer.byteLength(v1), v2: bytes.length, sse: Buffer.byteLength(frames[0]!) });
    store.applyServerEnvelope(snapshot);
    expect(await store.sendImageToInpaintRefine({ origin: 'gallery', entryId: id })).toBe(true);
    expect(store.getSnapshot().inpaintModal.refineContext).toMatchObject({ recipeRestored: true, seed: 99 });
    expect(store.getSnapshot().workspace.workspaceId).toBe('workspace_5');
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    const native = await request('workspace/export-native', {});
    expect(native.ok).toBe(true);
    expect(native.litegraphJson.nodes.length).toBe(native.nodeCount + native.noteCount);
    expect(native.noteCount).toBeGreaterThan(0);
    expect((await request('workspace/export-native', { workspace: ws })).litegraphJson.version).toBe(0.4);
    await request('gallery/star', { entryId: id });
    expect(frames.at(-1)).toContain('gallery_updated');
    expect(frames.at(-1)).not.toContain('workspaceSnapshot');
    const archived = await fresh.recordCompletedJob(record);
    const assets = await readdir(path.join(gallery, 'assets'));
    expect(assets.every(f => f.endsWith('.png'))).toBe(true);
    const file = await readFile(path.join(gallery, 'assets', archived.entry.entryId + '_0.png'));
    expect(inspectAndSanitizeWildWorkflow({ kind: 'bytes', bytes: file }, {
      inflateZlibBytes: (data, maxOutputLength) => inflateSync(data, { maxOutputLength }),
    }).sanitizedWorkspace.workspaceId).toBe(ws.workspaceId);
    expect(await readdir(recipes)).not.toContain('legacy_198.json');
    expect(await readdir(recipes)).toContain('legacy_199.json');
    await fresh.deleteEntry(id);
    expect(await readdir(recipes)).not.toContain(id + '.json');
  } finally {
    store.dispose();
    await host.dispose();
  }
}, 60_000);

it('rolls back a staged recipe and image on index failure and refuses a redirected recipe directory', async () => {
  const lib = new GalleryLibrary({
    resolveSharedDir: () => root,
    persistFileAtomically: async params => {
      if (params.targetPath === index) throw new Error('simulated index failure');
      return writeFileAtomicallyWithinRealRoot(params);
    },
  });
  await expect(lib.recordCompletedJob(record)).rejects.toThrow('simulated index failure');
  expect(await readdir(recipes)).toEqual([]);
  expect(await readdir(path.join(gallery, 'assets'))).toEqual([]);
  const redirected = path.join(root, 'redirected');
  await mkdir(redirected);
  await rm(recipes, { recursive: true });
  await symlink(redirected, recipes, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(lib.recordCompletedJob(record)).rejects.toMatchObject({ code: 'E_GALLERY_PATH_BOUNDARY' });
  expect(await readdir(redirected)).toEqual([]);

  await rm(recipes, { recursive: true, force: true });
  const okLib = new GalleryLibrary({ resolveSharedDir: () => root });
  const committed = await okLib.recordCompletedJob(record);
  await writeFile(path.join(redirected, committed.entry.entryId + '.json'), '{');
  await rm(recipes, { recursive: true, force: true });
  await symlink(redirected, recipes, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(okLib.getEntryRecipe(committed.entry.entryId)).rejects.toMatchObject({
    code: 'E_GALLERY_PATH_BOUNDARY',
    status: 403,
  });
});
