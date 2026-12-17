import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { buildPresetWorkspaceAst, inspectAndSanitizeWildWorkflow } from '../compiler/index.js';
import { BLOCK_CATALOG, QUICK_STYLE_PRESETS, type StoryboardState, type StoryboardTab, type ScratchWorkspaceAst, type ExecutionGateMode } from '../shared/index.js';
import { estimatePromptMemoryFootprint } from '../simulator/rx9070xt-simulator.js';
import type { BatchSweepManagerOptions } from './batch-sweep-manager.js';
import { isScratchWorkspaceCandidate } from './http-helpers.js';
import { type PreparedSubmission, verifyPromptGgufAssetsOnDisk } from './queue-scheduler.js';
import { PathBoundaryViolationError, readFileWithinRealRoot, withCrossProcessFileLock, writeFileAtomicallyWithinRealRoot } from './network-security.js';
import { exportProjectAsset, importCharacterCard } from './ecosystem-bridge.js';
import { characterWorkspaces, composeCharacterSheet } from './character-sheet-compositor.js';
import { alignShots, artworkIds, exportComic, selectShots } from './storyboard-workshop.js';

export const MAX_STORYBOARD_TABS = 24;
type Args = Record<string, unknown>;
type Origin = 'http_ui' | 'agent_tool';
type Options = Required<Pick<BatchSweepManagerOptions, 'compileWorkspaceOnHost' | 'queueScheduler' | 'galleryLibrary'>> & {
  root: string; current: () => ScratchWorkspaceAst; gate: () => ExecutionGateMode; revision: () => number;
  activate: (ws: ScratchWorkspaceAst, review: boolean) => void; publish: (s: StoryboardState) => void;
  alignGate?: (ws: ScratchWorkspaceAst, mode: ExecutionGateMode) => ScratchWorkspaceAst;
  restore?: (ws: ScratchWorkspaceAst) => void;
  persist?: typeof writeFileAtomicallyWithinRealRoot;
  galleryUpdated?:(payload:{entries:readonly import('../shared/types.js').GalleryArtworkRecord[];latestEntry:import('../shared/types.js').GalleryArtworkRecord})=>void;
};
const now = () => new Date().toISOString();
function tab(ws: ScratchWorkspaceAst, n: number): StoryboardTab {
  const code = 'Shot ' + String(n).padStart(2, '0');
  return {
    tabId: randomUUID(), shotCode: code, titleZh: ws.title || code, notesZh: '', workspace: ws, status: 'draft',
    lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null, updatedAt: now()
  };
}
function meta(t: StoryboardTab, a: Args) {
  for (const k of ['shotCode', 'titleZh', 'notesZh'] as const)
    if (typeof a[k] === 'string') t[k] = a[k].slice(0, 4096);
  t.updatedAt = now();
}


export interface EpDraftBaseline {
  readonly workspaceId: string;
  readonly workspaceRevision: number;
  readonly activeTabId: string;
}
export interface EpDraftScope extends EpDraftBaseline {
  readonly boardRevision: string;
  readonly existingTabs: number;
}
export interface EpDraftRow {
  readonly slot: string;
  readonly role: 'ep_cover' | 'single_cover';
  readonly title: string;
}
export class StoryboardEpDraftError extends Error {
  constructor(readonly code: 'E_EP_STALE' | 'E_EP_CAPACITY' | 'E_EP_TICKET', message: string) {
    super(message);
  }
}
type BoardFile = Awaited<ReturnType<typeof readFileWithinRealRoot>>;
function epStale(): never {
  throw new StoryboardEpDraftError('E_EP_STALE', '工作区或分镜已变化，请重新核对。');
}
function epTicketExpired(): never {
  throw new StoryboardEpDraftError('E_EP_TICKET', '确认已失效，请重新核对。');
}

/** The descriptor contributes display titles only. Never clone the active graph or its gate. */
function newEpWorkspace(row: EpDraftRow): ScratchWorkspaceAst {
  const hatId = 'hat_1', gateMode = 'review_first';
  return {
    schemaVersion: 1, workspaceId: randomUUID(), title: row.title, gateMode, rootHatId: hatId,
    blocks: { [hatId]: {
      id: hatId, kind: 'hat_workflow_entry', category: 'preset_hat', arch: 'universal',
      params: { ...BLOCK_CATALOG.hat_workflow_entry.defaultParams, gateMode }, inputs: {},
    } },
    detachedRootIds: [], updatedAt: now(),
  };
}

export class StoryboardManager {
  private state: StoryboardState;
  private readonly file: string;
  // Disk version and local baseline are distinct when the host hydrates a canvas.
  private binding?: { tabId: string; workspaceId: string; updatedAt: string; disk: string; local: string };
  private readonly initialRevision: number;
  private readonly tracked = new Set<string>();
  private pending = Promise.resolve();
  private serial = Promise.resolve();
  private readonly unsubscribe: () => void;
  constructor(private readonly o: Options) {
    this.initialRevision = o.revision();
    this.file = path.join(o.root, 'storyboard-tabs.json');
    const first = tab(o.current(), 1);
    this.state = { activeTabId: first.tabId, tabs: [first] };
    this.unsubscribe = o.queueScheduler.addJobLifecycleListener({
      onJobUpdated: j => {
        if (this.tracked.has(j.jobId) && (j.status !== 'running' || !j.progressStep)) this.refresh();
      }
    });
  }
  snapshot() { return this.state; }
  requiresCspackReview(workspaceId?: string): boolean {
    const board = this.state;
    return board.tabs.some(t => t.importReview === 'cspack' &&
      (t.tabId === board.activeTabId || t.workspace.workspaceId === workspaceId));
  }
  async saveBoundWorkspace() {
    if (this.binding && JSON.stringify(this.o.current()) !== this.binding.local) {
      await this.execute({ action: 'save_bound' }, 'http_ui');
    }
  }
  listTabs() { return this.execute({ action: 'list_tabs' }, 'http_ui'); }
  createTab(a: Args = {}) { return this.execute({ ...a, action: 'create_tab' }, 'http_ui'); }
  switchTab(tabId: string) { return this.execute({ action: 'switch_tab', tabId }, 'http_ui'); }
  duplicateTab(tabId: string) { return this.execute({ action: 'duplicate_tab', tabId }, 'http_ui'); }
  closeTab(tabId: string) { return this.execute({ action: 'close_tab', tabId }, 'http_ui'); }
  updateTabMeta(tabId: string, a: Args) { return this.execute({ ...a, action: 'update_tab_meta', tabId }, 'http_ui'); }
  runBatch(a: { origin: Origin; tabIds?: string[]; targetQueue: 'normal' | 'idle'; userApproved?: boolean; }) {
    return this.execute({ ...a, action: 'run_batch' }, a.origin);
  }
  async dispose() { this.unsubscribe(); await this.pending; await this.serial; }
  refresh() {
    if (!this.tracked.size) return;
    this.pending = this.pending.then(async () => { if (this.tracked.size) await this.execute({ action: 'list_tabs' }, 'http_ui'); })
      .catch(e => console.error('分镜回填失败', e));
  }
  private reconcile(s: StoryboardState) {
    const jobs = this.o.queueScheduler.getJobsSnapshot();
    const gallery = this.o.galleryLibrary.getCachedList();
    for (const t of s.tabs) {
      if (!t.lastJobId) continue;
      const job = jobs.find(j => j.jobId === t.lastJobId);
      const entry = gallery.find(e => e.jobId === t.lastJobId);
      if (!job && !entry) continue;
      const status = entry || job?.status === 'succeeded' ? 'succeeded' :
        job?.status === 'queued' || job?.status === 'idle_queued' ? 'queued' :
          job?.status === 'submitting' || job?.status === 'running' ? 'running' : 'failed';
      if (t.status !== status || entry && entry.entryId !== t.lastGalleryEntryId) t.updatedAt = now();
      t.status = status;
      t.lastGalleryEntryId = entry?.entryId ?? t.lastGalleryEntryId;
      t.latestOutputUrl = entry?.imageUrls[0] ?? job?.outputImageUrls[0] ?? t.latestOutputUrl;
      if (entry || status === 'failed') this.tracked.delete(t.lastJobId);
    }
  }

  private async prepareBatch(s: StoryboardState, a: Args, origin: Origin, revision: number, batch: PreparedSubmission[], signal?: AbortSignal) {
    if (a.targetQueue !== undefined && !['normal', 'idle'].includes(String(a.targetQueue))) throw Error('无效队列');
    const ids = a.tabIds ?? s.tabs.map(t => t.tabId);
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw Error('分镜列表无效');
    const tabs = ids.map(id => s.tabs.find(t => t.tabId === id));
    const scheduler = this.o.queueScheduler;
    const shared = scheduler.resolveEffectiveSharedDirSync();
    const preflightTabs = [];
    const prepared: { tab: StoryboardTab; submission: PreparedSubmission }[] = [];
    for (const t of tabs) {
      if (!t) throw Error('分镜不存在');
      signal?.throwIfAborted();
      try {
        const p = await this.o.compileWorkspaceOnHost(t.workspace);
        const c = p.compiled;
        const summary = {
          tabId: t.tabId, arch: c.arch, tier: c.tier, seed: c.seed, summaryZh: c.summaryZh,
          vramEstimate: c.comfyPrompt ? estimatePromptMemoryFootprint(c.comfyPrompt) : null
        };
        if (!c.ok || !c.comfyPrompt) {
          preflightTabs.push({ ...summary, ok: false, diagnostics: c.diagnostics });
          continue;
        }
        await scheduler.verifyStoryboardInputs(p);
        await verifyPromptGgufAssetsOnDisk(c.comfyPrompt, shared);
        const commit = scheduler.prepareSubmission({
          ...p, seedOverride: c.seed, targetQueue: a.targetQueue === 'idle' ? 'idle' : 'normal',
          userApproved: true, requireHostMaskMeasurement: true
        });
        if (!('entry' in commit)) {
          preflightTabs.push({ ...summary, ok: false, diagnostics: commit.compiled.diagnostics });
          continue;
        }
        preflightTabs.push({ ...summary, ok: true, diagnostics: c.diagnostics });
        prepared.push({ tab:t, submission:commit });
      } catch (e) { preflightTabs.push({ tabId: t.tabId, ok: false, errorZh: String(e) }); }
    }
    signal?.throwIfAborted();
    const gateMode = this.o.gate();
    const result = { ok: true, gateMode, accepted: false, preflightTabs };
    if ((gateMode === 'review_first' || tabs.some(t => t?.importReview === 'cspack')) &&
        (origin === 'agent_tool' || a.userApproved !== true))
      return { ...result, status: 'awaiting_user_approval' };
    if (prepared.length !== tabs.length) return { ...result, ok: false, status: 'blocked_by_guardrails' };
    if (this.o.revision() !== revision || shared !== scheduler.resolveEffectiveSharedDirSync()) throw Error('画布或环境已变化，请重新确认');
    for (const {tab,submission} of prepared) {
      Object.assign(tab, { lastJobId:submission.entry.record.jobId, status:'queued', updatedAt:now(),
        lastGalleryEntryId:null, latestOutputUrl:null });
      batch.push(submission);
    }
    return { ...result, status: 'enqueued', accepted: true };
  }


  private serialize<R>(work: () => Promise<R>): Promise<R> {
    // A local reader must not compete for the file lock with its own job callback.
    const operation = this.serial.then(work);
    this.serial = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async readBoardFile(): Promise<BoardFile> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readFileWithinRealRoot(this.o.root, this.file, { maxBytes: 64 * 1024 * 1024 });
      } catch (err) {
        if (attempt >= 3 || !(err instanceof PathBoundaryViolationError) || !err.message.includes('父级目录发生并发重命名')) throw err;
        await new Promise(r => setTimeout(r, 8 * (attempt + 1)));
      }
    }
  }

  private scopeEpBoard(read: BoardFile, baseline: EpDraftBaseline) {
    const o = this.o, local = o.current(), revision = o.revision();
    if (local.workspaceId !== baseline.workspaceId || revision !== baseline.workspaceRevision) epStale();
    const board: StoryboardState = read ? JSON.parse(read.bytes.toString()) : structuredClone(this.state);
    if (!Array.isArray(board.tabs) || board.tabs.length < 1 || board.tabs.length > MAX_STORYBOARD_TABS ||
        board.activeTabId !== baseline.activeTabId) epStale();
    const active = board.tabs.find(item => item.tabId === board.activeTabId);
    if (!active || !isScratchWorkspaceCandidate(active.workspace) || active.workspace.workspaceId !== local.workspaceId) epStale();
    const binding = this.binding;
    if (binding) {
      if (!read || binding.tabId !== active.tabId || binding.workspaceId !== local.workspaceId ||
          binding.disk !== JSON.stringify(active.workspace) || binding.local !== JSON.stringify(local)) epStale();
    } else if (read) {
      if (JSON.stringify(active.workspace) !== JSON.stringify(local)) epStale();
    } else {
      // A first board need not have a disk file yet; its authoritative active canvas is the baseline.
      active.workspace = local;
    }
    const previous = read?.bytes ?? Buffer.from(JSON.stringify(board));
    const boardRevision = createHash('sha256').update(read ? 'persisted\0' : 'initial\0').update(previous).digest('hex');
    return { board, active, local, previous, scope: {
      workspaceId: local.workspaceId, workspaceRevision: revision, activeTabId: board.activeTabId,
      boardRevision, existingTabs: board.tabs.length,
    } satisfies EpDraftScope };
  }

  /** Pure board preflight; unlike legacy list_tabs this never reconciles or persists. */
  prepareEpDraftScope(baseline: EpDraftBaseline): Promise<EpDraftScope> {
    return this.serialize(async () => this.scopeEpBoard(await this.readBoardFile(), baseline).scope);
  }

  /** Dedicated HTTP confirmation ports, absent from generic actions and agent tools. */
  async appendEpDrafts(scope: EpDraftScope, rows: readonly EpDraftRow[], expiresAt: number, signal?: AbortSignal) {
    if (rows.length < 3 || rows.length > 13 || rows.some((row, index) =>
      row.slot !== String(index).padStart(2, '0') || row.role !== (index === 0 ? 'ep_cover' : 'single_cover'))) {
      throw new StoryboardEpDraftError('E_EP_TICKET', '确认清单已失效，请重新核对。');
    }
    return this.appendReviewed(scope, rows.length, expiresAt, signal, () => true, start => rows.map((row, index) => {
      const entry = tab(newEpWorkspace(row), start + index + 1);
      entry.shotCode = 'Tab ' + row.slot;
      entry.notesZh = (row.role === 'ep_cover' ? '专辑主封面' : '单曲封面') + ' · 1:1 待审占位';
      return entry;
    }));
  }

  appendCspackDrafts(scope: EpDraftScope, rows: readonly ScratchWorkspaceAst[], expiresAt: number,
    signal: AbortSignal, fresh: () => boolean) {
    if (rows.length < 1 || rows.length > 8 || rows.some(w => w.gateMode !== 'review_first' ||
      w.blocks[w.rootHatId]?.params.gateMode !== 'review_first')) epTicketExpired();
    return this.appendReviewed(scope, rows.length, expiresAt, signal, fresh, start => rows.map((workspace, index) => {
      const added = tab({ ...workspace, workspaceId: randomUUID(), updatedAt: now() }, start + index + 1);
      added.importReview = 'cspack';
      return added;
    }));
  }

  private appendReviewed(scope: EpDraftScope, count: number, expiresAt: number, signal: AbortSignal | undefined,
    fresh: () => boolean, create: (n: number) => StoryboardTab[]) {
    return this.serialize(() => withCrossProcessFileLock(this.o.root, this.file + '.lock', async () => {
      signal?.throwIfAborted();
      if (!(Date.now() < expiresAt)) epTicketExpired();
      if (!fresh()) epStale();
      const { board, active, local, previous, scope: current } = this.scopeEpBoard(await this.readBoardFile(), scope);
      if (current.boardRevision !== scope.boardRevision || current.existingTabs !== scope.existingTabs) epStale();
      if (board.tabs.length + count > MAX_STORYBOARD_TABS) {
        throw new StoryboardEpDraftError('E_EP_CAPACITY', '分镜容量不足，未创建任何分镜。');
      }
      const added = create(board.tabs.length);
      board.tabs.push(...added);
      const data = JSON.stringify(board);
      if (Buffer.byteLength(data) > 64 * 1024 * 1024) {
        throw new StoryboardEpDraftError('E_EP_CAPACITY', '分镜容量不足，未创建任何分镜。');
      }
      const persist = this.o.persist ?? writeFileAtomicallyWithinRealRoot;
      signal?.throwIfAborted();
      if (!(Date.now() < expiresAt)) epTicketExpired();
      if (!fresh()) epStale();
      await persist({ rootDir: this.o.root, targetPath: this.file, data });
      if (this.o.revision() !== scope.workspaceRevision || this.o.current() !== local ||
          signal?.aborted || !(Date.now() < expiresAt) || !fresh()) {
        await persist({ rootDir: this.o.root, targetPath: this.file, data: previous });
        signal?.throwIfAborted();
        if (!(Date.now() < expiresAt)) epTicketExpired();
        epStale();
      }
      if (!this.binding) this.binding = {
        tabId: active.tabId, workspaceId: active.workspace.workspaceId, updatedAt: active.workspace.updatedAt,
        disk: JSON.stringify(active.workspace), local: JSON.stringify(local),
      };
      // Only install the durable board; no activation, job preparation or queue work.
      this.state = board;
      this.o.publish(board);
      return { activeTabId: board.activeTabId, createdTabIds: added.map(item => item.tabId) };
    }));
  }

  execute(a: Args, origin: Origin, signal?: AbortSignal) {
    return this.serialize(() => this.transaction(a, origin, signal));
  }

  private async transaction(a: Args, origin: Origin, signal?: AbortSignal) {
    const o = this.o;
    if (a.action === 'export_project_asset' || a.action === 'export_ecosystem_asset') return exportProjectAsset(a, o.galleryLibrary, signal);
    return withCrossProcessFileLock(o.root, this.file + '.lock', async () => {
      signal?.throwIfAborted();
      const read = await this.readBoardFile();
      const s: StoryboardState = read ? JSON.parse(read.bytes.toString()) : structuredClone(this.state);
      const current = s.tabs.find(t => t.tabId === s.activeTabId);
      if (!current || s.tabs.length > MAX_STORYBOARD_TABS || !isScratchWorkspaceCandidate(current.workspace))
        throw Error('分镜状态无效');
      const rev = o.revision();
      const previous = read?.bytes.toString() ?? JSON.stringify(s);
      const shared = a.action === 'run_batch' ? o.queueScheduler.resolveEffectiveSharedDirSync() : undefined;
      const local = o.current();
      const binding = this.binding;
      const batch: PreparedSubmission[] = [];
      const dirty = binding && JSON.stringify(local) !== binding.local;
      let saved: StoryboardTab | undefined;
      if (a.action !== 'list_tabs' && dirty) {
        const bound = s.tabs.find(t => t.tabId === binding.tabId);
        if (!bound || bound.workspace.workspaceId !== binding.workspaceId ||
            bound.workspace.updatedAt !== binding.updatedAt || JSON.stringify(bound.workspace) !== binding.disk) {
          throw new Error('分镜已由另一实例修改或关闭，本地编辑已保留，请备份后重新加载。');
        }
        bound.workspace = local;
        bound.updatedAt = now();
        saved = bound;
      } else if (!read && !binding) {
        current.workspace = local;
      }
      this.reconcile(s);
      const target = s.tabs.find(t => t.tabId === (a.tabId ?? s.activeTabId));
      if (!target) throw Error('分镜不存在');
      let activate: StoryboardTab | undefined;
      let review = false;
      let result: Args = { ok: true };
      const add = (workspace: ScratchWorkspaceAst) => {
        if (s.tabs.length >= MAX_STORYBOARD_TABS) throw Error('最多 24 个分镜');
        const item = tab({ ...workspace, workspaceId: randomUUID() }, s.tabs.length + 1);
        meta(item, a);
        s.tabs.push(item);
        return item;
      };
      switch (a.action) {
        case 'create_character_sheet_tabs': {
          const created=characterWorkspaces(a,MAX_STORYBOARD_TABS-s.tabs.length).map(add);
          activate=created[0];
          result.createdTabIds=created.map(t=>t.tabId);
          review=true;
          break;
        }
        case 'compose_character_sheet': {
          const ids=artworkIds(selectShots(s.tabs,a),a);
          const sheet=await composeCharacterSheet(a,ids,o.galleryLibrary,o.queueScheduler.resolveEffectiveSharedDirSync(),signal);
          result=sheet.result;
          o.galleryUpdated?.({entries:sheet.archived.allEntries,latestEntry:sheet.archived.allEntries[0]!});
          break;
        }
        case 'export_comic_layout':
          result=await exportComic(selectShots(s.tabs,a),a,o.galleryLibrary,o.queueScheduler.resolveEffectiveSharedDirSync(),signal);
          break;
        case 'align_bpm_timeline': {
          const shots=selectShots(s.tabs,a);
          const aligned=await alignShots(shots,a,o.queueScheduler.resolveEffectiveSharedDirSync(),signal);
          // The closed agent schema exposes timing warnings via notes. HTTP and exports keep numeric fields.
          result=origin==='agent_tool' ? {...aligned, timeline:aligned.timeline.map(
            ({actualClipSec,clampedByTier,...row}) => clampedByTier
              ? {...row,notesZh:'已按档位截断，实际 '+actualClipSec.toFixed(3)+' s · '+row.notesZh}
              : row
          )} : aligned;
          if(a.applyToTabs===true){
            review=true;
            activate=current;
          }
          break;
        }
        case 'save_bound':
        case 'list_tabs': break;
        case 'update_tab_meta': meta(target, a); break;
        case 'close_tab':
          if (s.tabs.length === 1) throw Error('至少保留一个分镜');
          s.tabs.splice(s.tabs.indexOf(target), 1);
          if (target === current) activate = s.tabs[0];
          break;
        case 'switch_tab': activate = target; break;
        case 'duplicate_tab':
          activate = add(target.workspace);
          if (target.importReview === 'cspack') activate.importReview = 'cspack';
          break;
        case 'create_tab': {
          let ws = current.workspace;
          if (a.presetId) {
            if (!Object.hasOwn(QUICK_STYLE_PRESETS, String(a.presetId))) throw Error('未知预设');
            ws = buildPresetWorkspaceAst(a.presetId as keyof typeof QUICK_STYLE_PRESETS);
          } else if (a.workflowJson) {
            const data = typeof a.workflowJson === 'string' ? JSON.parse(a.workflowJson) : a.workflowJson;
            const report = inspectAndSanitizeWildWorkflow({ kind: 'json_object', data, filename: 'workflow.json' });
            if (!report.sanitizedWorkspace) throw Error('工作流无效');
            ws = report.sanitizedWorkspace;
            review = true;
          } else if (a.blank === true) {
            const hat = ws.blocks[ws.rootHatId]!;
            ws = { ...ws, blocks: { [hat.id]: { ...hat, inputs: {}, nextId: undefined } }, detachedRootIds: [] };
          }
          activate = add(ws);
          if (!a.presetId && !a.workflowJson && a.blank !== true && current.importReview === 'cspack') {
            activate.importReview = 'cspack';
          }
          break;
        }
        case 'import_character_card':
        case 'import_visual_dna': {
          const workspaces = await importCharacterCard(a, o.queueScheduler.resolveEffectiveSharedDirSync(), signal);
          activate = workspaces.map(add)[0];
          review = true;
          break;
        }
        case 'run_batch': result = await this.prepareBatch(s, a, origin, rev, batch, signal); break;
        default: throw Error('未知分镜操作');
      }
      if (activate) {
        signal?.throwIfAborted();
        if (rev !== o.revision()) throw Error('画布已更新，请重试');
        if (activate.importReview === 'cspack') {
          if (origin === 'agent_tool') throw Error('请在工作台手动打开待审配方。');
          review = true;
        }
        s.activeTabId = activate.tabId;
        if (o.alignGate) activate.workspace = o.alignGate(activate.workspace, review ? 'review_first' : o.gate());
      }
      this.reconcile(s);
      const data = JSON.stringify(s);
      const persist = o.persist ?? writeFileAtomicallyWithinRealRoot;
      if (data !== read?.bytes.toString()) {
        await persist({rootDir:o.root,targetPath:this.file,data});
        // Approval or environment may change while the file operation yields.
        if ((activate || batch.length) && (o.revision() !== rev || signal?.aborted ||
            (batch.length && (result.gateMode !== o.gate() || !o.queueScheduler.canPublishIn(shared!))))) {
          await persist({rootDir:o.root,targetPath:this.file,data:previous});
          signal?.throwIfAborted();
          throw Error('画布或环境已变化，请重新确认');
        }
      }
      // A failed write must never publish jobs or switch the host canvas.
      if (batch.length) {
        for (const item of batch) this.tracked.add(item.entry.record.jobId);
        o.queueScheduler.publishPrepared(batch);
      }
      const restore = !binding && read && rev === this.initialRevision && o.revision() === rev;
      if (activate) o.activate(activate.workspace, review);
      else if (restore) {
        const forceReview = current.importReview === 'cspack';
        const workspace = forceReview && o.alignGate ? o.alignGate(current.workspace, 'review_first') : current.workspace;
        if (o.restore) o.restore(workspace);
        else o.activate(workspace, forceReview);
      }
      const synced = activate ?? saved ?? (!binding ? current : undefined);
      if (synced) {
        const disk = synced.workspace;
        this.binding = { tabId:synced.tabId, workspaceId:disk.workspaceId, updatedAt:disk.updatedAt,
          disk:JSON.stringify(disk), local:JSON.stringify(activate || restore ? o.current() : local) };
      }
      this.state = s;
      if (a.action !== 'list_tabs' || data !== read?.bytes.toString()) o.publish(s);
      return { ...result, ...s };
    });
  }
}
