import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import type { GalleryLibrary } from '../src/host/gallery-library.js';
import { writeFileAtomicallyWithinRealRoot } from '../src/host/network-security.js';
import type { QueueScheduler } from '../src/host/queue-scheduler.js';
import { StoryboardManager, type EpDraftRow } from '../src/host/storyboard-manager.js';
import type { StoryboardState, StoryboardTab } from '../src/shared/types.js';

const rows = [
  { slot: '00', role: 'ep_cover', title: 'Album' },
  { slot: '01', role: 'single_cover', title: 'Song one' },
  { slot: '02', role: 'single_cover', title: 'Song two' },
] as const satisfies readonly EpDraftRow[];

it('keeps D20 draft writes all-or-none at durable failure, stale-after-write, abort, and exact capacity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'd20-board-txn-'));
  const file = path.join(root, 'storyboard-tabs.json');
  let revision = 7;
  const opened = '2026-01-12T00:00:00.000Z';
  const active = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
    workspaceId: 'workspace-ep-original', gateMode: 'auto_run',
  });
  const original: StoryboardTab = {
    tabId: 'tab-ep-original', shotCode: 'Unchanged', titleZh: 'Original', notesZh: 'keep all metadata',
    workspace: active, status: 'draft', lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null, updatedAt: opened,
  };
  const board: StoryboardState = { activeTabId: original.tabId, tabs: [original] };
  const baseline = () => ({ workspaceId: active.workspaceId, workspaceRevision: revision, activeTabId: original.tabId });
  const validUntil = () => Date.now() + 60_000;
  const publish = vi.fn(), activate = vi.fn(), alignGate = vi.fn(), restore = vi.fn();
  const compileWorkspaceOnHost = vi.fn(async () => { throw Error('drafts must not compile'); });
  const getJobsSnapshot = vi.fn(() => { throw Error('drafts must not access the scheduler'); });
  const getCachedList = vi.fn(() => { throw Error('drafts must not access the gallery'); });
  const queueScheduler = { addJobLifecycleListener: () => () => {}, getJobsSnapshot } as unknown as QueueScheduler;
  const galleryLibrary = { getCachedList } as unknown as GalleryLibrary;
  const controller = new AbortController();
  let behavior: 'failure' | 'revise' | 'abort' | 'ordinary' = 'ordinary';
  const persist: typeof writeFileAtomicallyWithinRealRoot = vi.fn(async params => {
    if (behavior === 'failure') throw Error('synthetic durable failure');
    const result = await writeFileAtomicallyWithinRealRoot(params);
    if (behavior === 'revise') { behavior = 'ordinary'; revision += 1; }
    if (behavior === 'abort') { behavior = 'ordinary'; controller.abort(); }
    return result;
  });
  const manager = new StoryboardManager({
    root, current: () => active, gate: () => 'auto_run', revision: () => revision,
    compileWorkspaceOnHost, queueScheduler, galleryLibrary, publish, activate, restore, alignGate, persist,
  });
  try {
    // Raw bytes, not just parsed equivalence, must survive a proved rollback.
    const previous = JSON.stringify(board, null, 2) + '\n';
    await writeFile(file, previous);
    const snapshot = manager.snapshot();
    let scope = await manager.prepareEpDraftScope(baseline());
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(persist).not.toHaveBeenCalled();

    behavior = 'failure';
    await expect(manager.appendEpDrafts(scope, rows, validUntil())).rejects.toThrow('synthetic durable failure');
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(manager.snapshot()).toBe(snapshot);
    expect(publish).not.toHaveBeenCalled();

    behavior = 'revise';
    await expect(manager.appendEpDrafts(scope, rows, validUntil())).rejects.toMatchObject({ code: 'E_EP_STALE' });
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(manager.snapshot()).toBe(snapshot);
    expect(publish).not.toHaveBeenCalled();

    scope = await manager.prepareEpDraftScope(baseline());
    behavior = 'abort';
    await expect(manager.appendEpDrafts(scope, rows, validUntil(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(manager.snapshot()).toBe(snapshot);
    expect(publish).not.toHaveBeenCalled();
    await expect(manager.appendEpDrafts(scope, rows, Date.now() - 1)).rejects.toMatchObject({ code: 'E_EP_TICKET' });

    const extra = Array.from({ length: 21 }, (_, i): StoryboardTab => ({
      ...original, tabId: 'old-tab-' + i, workspace: { ...active, workspaceId: 'old-workspace-' + i },
    }));
    const crowded = JSON.stringify({ ...board, tabs: [original, ...extra] });
    await writeFile(file, crowded);
    scope = await manager.prepareEpDraftScope(baseline());
    await expect(manager.appendEpDrafts(scope, rows, validUntil())).rejects.toMatchObject({ code: 'E_EP_CAPACITY' });
    expect(await readFile(file, 'utf8')).toBe(crowded);
    expect(publish).not.toHaveBeenCalled();

    const remaining = { ...board, tabs: [original, ...extra.slice(1)] };
    await writeFile(file, JSON.stringify(remaining));
    scope = await manager.prepareEpDraftScope(baseline());
    const completed = await manager.appendEpDrafts(scope, rows, validUntil());
    expect(completed.activeTabId).toBe(original.tabId);
    expect(completed.createdTabIds).toHaveLength(3);
    const durable = JSON.parse(await readFile(file, 'utf8')) as StoryboardState;
    expect(durable.tabs).toHaveLength(24);
    expect(durable.tabs.slice(0, 21)).toEqual(remaining.tabs);
    expect(manager.snapshot()).toEqual(durable);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(durable);
    expect(activate).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(alignGate).not.toHaveBeenCalled();
    expect(compileWorkspaceOnHost).not.toHaveBeenCalled();
    expect(getJobsSnapshot).not.toHaveBeenCalled();
    expect(getCachedList).not.toHaveBeenCalled();
    expect(active.gateMode).toBe('auto_run');
    await expect(manager.appendEpDrafts(scope, rows, validUntil())).rejects.toMatchObject({ code: 'E_EP_STALE' });
    expect(publish).toHaveBeenCalledTimes(1);
  } finally {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);
