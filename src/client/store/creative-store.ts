import { EP_DESCRIPTOR_MAX_BYTES, type EpDescriptorFormat } from '../../shared/ep-visual-plan.js';
import type { StoryboardState } from '../../shared/types.js';
import type { CspackExportReview, EpDraftReceipt, EpDraftReview } from './studio-types.js';
import {
  cspackEndpoint,
  confirmCspackImport,
  prepareCspackImport,
  type CspackImportReview,
} from './cspack-transport.js';
import { epEndpoint } from './ep-draft-transport.js';
import { macroInstance, unpackMacroGroupInWorkspace } from '../../compiler/macro-expander.js';
import { type GalleryArtworkRecord, type ModelArch } from '../../shared/index.js';
import type {
  ConfigureLiveSketchRequest,
  LiveSketchMode,
  LiveSketchResult,
  LiveSketchState,
  OfferLiveSketchFrameRequest,
  OfferLiveSketchFrameResult,
} from '../../shared/live-sketch-types.js';
import type { AnimaticTextOptions } from './studio-types.js';
import * as workspaceOps from './workspace-ops.js';
import { GalleryStore } from './gallery-store.js';

export type EpDraftPreview = Omit<EpDraftReview, 'ticket'>;
export type CspackPreview = Omit<CspackExportReview, 'ticket'>;
export type CspackImportPreview = Omit<CspackImportReview, 'ticket'>;

export class CreativeStore extends GalleryStore {
  private readonly recipes = new Map<string,Promise<GalleryArtworkRecord>>();
  protected readonly sketchListeners = new Set<(state: LiveSketchState | null) => void>();

  get hasLiveSketchTransport(): boolean {
    return !!this.transport.configureLiveSketch && !!this.transport.offerLiveSketchFrame;
  }

  subscribeLiveSketch(listener: (state: LiveSketchState | null) => void): () => void {
    this.sketchListeners.add(listener);
    return () => { this.sketchListeners.delete(listener); };
  }

  protected notifyLiveSketch(state: LiveSketchState | null): void {
    for (const listener of this.sketchListeners) listener(state);
  }

  async openLiveSketch(mode: LiveSketchMode, explicitConsent = false): Promise<LiveSketchResult> {
    const send = this.transport.configureLiveSketch;
    if (!send || !this.hasLiveSketchTransport) return { ok: false, state: null, code: 'NOT_AVAILABLE' };
    const workspace = this.workspace;
    try { await this.awaitCanvasSync(); } catch { return { ok: false, state: null, code: 'STALE_REVISION' }; }
    if (this.workspace !== workspace || this.syncedBaselineRevision < 1 ||
        this.syncedBaselineRevision !== this.hostWorkspaceRevision) {
      return { ok: false, state: null, code: 'STALE_REVISION' };
    }
    if (this.health.remoteCompute?.connected) return { ok: false, state: null, code: 'LOCAL_ONLY' };
    if (!this.compiled.ok) return { ok: false, state: null, code: 'NOT_AVAILABLE' };
    if (mode === 'live' && (!explicitConsent || workspace.gateMode !== 'auto_run')) {
      return { ok: false, state: null, code: 'REVIEW_REQUIRED' };
    }
    return send.call(this.transport, { action: 'configure_live_sketch', op: 'open', mode, baseRevision: this.syncedBaselineRevision,
      ...(mode === 'live' && explicitConsent ? { consent: true as const } : {}) });
  }

  async readLiveSketchState(): Promise<LiveSketchResult> {
    const res = await this.transport.configureLiveSketch?.({ action: 'configure_live_sketch', op: 'status' });
    return res ?? { ok: false, state: null, code: 'NOT_AVAILABLE' };
  }

  async closeLiveSketch(sessionId: string): Promise<LiveSketchResult> {
    const request: ConfigureLiveSketchRequest = { action: 'configure_live_sketch', op: 'close', sessionId };
    const res = await this.transport.configureLiveSketch?.(request);
    return res ?? { ok: false, state: null, code: 'NOT_AVAILABLE' };
  }

  async offerLiveSketchFrame(request: OfferLiveSketchFrameRequest): Promise<OfferLiveSketchFrameResult> {
    const send = this.transport.offerLiveSketchFrame;
    if (!send) return { ok: false, state: null, code: 'NOT_AVAILABLE' };
    const gate = this.workspace.gateMode;
    if ((request.trigger === 'edit' && (gate !== 'auto_run' || request.userApproved !== undefined)) ||
        (request.trigger === 'manual' && request.userApproved !== true)) {
      return { ok: false, state: null, code: 'REVIEW_REQUIRED' };
    }
    if (this.health.remoteCompute?.connected) return { ok: false, state: null, code: 'LOCAL_ONLY' };
    if (!this.compiled.ok) return { ok: false, state: null, code: 'NOT_AVAILABLE' };
    return send.call(this.transport, request);
  }
  fetchGalleryRecipe(id: string) {
    const cached = this.recipes.get(id);
    if (cached) return cached;
    if (!this.transport.fetchGalleryRecipe) return Promise.reject(new Error('无法获取完整配方'));
    const pending = this.transport.fetchGalleryRecipe(id).catch(error => {
      this.recipes.delete(id);
      throw error;
    });
    if (this.recipes.size >= 48) this.recipes.delete(this.recipes.keys().next().value!);
    this.recipes.set(id,pending);
    return pending;
  }

  async studioAction(route:string,body?:Record<string,unknown>) {
    if (!this.transport.studioAction) throw Error('宿主未提供此操作');
    const result=await this.transport.studioAction(route,body);
    if (result.health) this.health=result.health;
    if (result.customMacros) this.customMacros=result.customMacros;
    this.emit();
    return result;
  }

  async packMacro(args:Record<string,unknown>) {
    const before=this.workspace;
    const result=await this.studioAction('macros/save',{...args,workspace:before,previewOnly:true});
    if(before!==this.workspace || !result.workspace) throw Error('已保存组合，画布有变更，请从积木箱插入');
    this.applyLesson(result.workspace,'打包组合积木');
  }

  unpackMacro(id:string) {
    try { this.applyLesson(unpackMacroGroupInWorkspace(this.workspace,id),'原地拆开还原'); }
    catch(e) { this.notifyStatus(String(e)); }
  }

  insertMacro(id:string) {
    const record=this.customMacros.find(x=>x.macroId===id);
    if (!record) return;
    const chain=workspaceOps.getActiveChainIds(this.workspace);
    const at=this.selectedBlockId && chain.includes(this.selectedBlockId) && this.workspace.blocks[this.selectedBlockId]?.kind!=='image_output_stage'
      ? this.selectedBlockId : chain.at(-2) ?? this.workspace.rootHatId;
    this.addBlockAfter('macro_custom_group',at,{arch:'universal',params:macroInstance(record,'template').params,collapsed:false});
  }

  async recipe(json?:string) {
    try {
      if (json !== undefined) {
        await this.awaitCanvasSync();
        const tabId = this.storyboard?.activeTabId;
        const {workspace,dependencyReport:d}=await this.studioAction('presets/import-csrecipe',{csrecipeJson:json});
        if (!workspace || !d) throw Error('配方无效');
        this.dependencyHint=[...d.missingModelPacks,...d.missingCustomNodes].join('、') || '已齐备';
        this.adoptAuthoritativeWorkspace(workspace);
        const board = this.storyboard;
        if (board && tabId && board.activeTabId === tabId) {
          this.storyboard = { ...board, tabs: board.tabs.map(tab => tab.tabId === tabId
            ? { ...tab, workspace, titleZh: workspace.title } : tab) };
          this.emit();
          if (this.transport.storyboard && !await this.manageStoryboard('update-meta', { tabId, titleZh: workspace.title })) {
            this.notifyStatus('配方已载入，镜头标题未能保存。依赖检查 · '+this.dependencyHint);
            return;
          }
        }
        this.notifyStatus('已载入配方，先审积木再跑。依赖检查 · '+this.dependencyHint);
        this.emit();
      } else {
        const {csrecipeJson}=await this.studioAction('presets/export-csrecipe',{workspace:this.workspace});
        if (!csrecipeJson) throw Error('导出失败');
        const a=document.createElement('a');
        a.href=URL.createObjectURL(new Blob([csrecipeJson],{type:'application/json'}));
        a.download='workspace.csrecipe.json';
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      }
    } catch(e) { this.dependencyHint=String(e); this.notifyStatus(String(e));this.emit(); }
  }

  async applyDirector(edit:import('../../compiler/director.js').DirectorEdit) {
    if (!this.transport.prepareDirector) throw new Error('当前宿主未启用构图导演板。');
    const base=this.workspace;
    const {workspace,changedBlockIds}=await this.transport.prepareDirector(base,edit);
    if (this.workspace!==base) throw new Error('画布已更新，请重新打开导演板。');
    this.commitWorkspace(workspace,'应用构图导演板',{markDirty:true,highlightBlockIds:changedBlockIds,
      showUndoToastMessage:'构图已写入画布'});
  }

  async exportNative() {
    try {
      if (!this.transport.exportNative) throw new Error('当前宿主不支持教学导出');
      const result = await this.transport.exportNative(this.workspace);
      if (typeof document !== 'undefined') {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(result.litegraphJson,null,2)],{type:'application/json'}));
        a.download = result.filename;
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      }
      return result;
    } catch (error) { this.notifyStatus(String(error)); }
  }

  async uploadCreative(blockId:string, key:string, file: File) {
    const version = this.localWorkspaceVersion;
    try {
      if (!this.transport.uploadInputImage) throw new Error('当前宿主不支持上传');
      const base64 = await new Promise<string>((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = ()=>resolve(String(reader.result).split(',')[1]!);
        reader.onerror = ()=>reject(reader.error);
        reader.readAsDataURL(file);
      });
      const res = await this.transport.uploadInputImage({filename:file.name,dataBase64:base64});
      const name = res.relativePath || res.filename;
      if (!res.ok || !name) throw new Error(res.error ?? '上传失败');
      if (this.localWorkspaceVersion !== version) throw new Error('上传期间画布已变化，请重新选择图片');
      this.updateBlockParam(blockId,key,name);
      return res.viewUrl;
    } catch (error) { this.notifyStatus(String(error)); }
  }

  async mountInspected(item:import('../../shared/types.js').LocalInspectItem, arch:ModelArch) {
    if (!item.compatibleWithActiveArch || !/\.safetensors$/i.test(item.filename)
      || (item.detectedArch!=='universal' && item.detectedArch!==arch)) return false;
    try {
      await this.awaitCanvasSync();
      if (this.compiled.arch!==arch || !this.transport.mountLocalLora) return false;
      const editSeq=this.localUserEditSeq;
      const result=await this.transport.mountLocalLora({loraName:item.filename,arch,triggerWords:item.triggerWords});
      if (!result.ok || !result.workspace) throw new Error(result.error ?? '无法挂载本机模型');
      if (this.localUserEditSeq!==editSeq || this.workspace.workspaceId!==result.workspace.workspaceId ||
        (result.workspaceRevision && this.hostWorkspaceRevision>result.workspaceRevision)) {
        await this.syncWorkspaceFromHost();
        throw new Error('挂载期间画布已更新，请复核触发词');
      }
      const {getActiveChainIds,updateBlockParam} = workspaceOps;
      let next=result.workspace;
      const positive=getActiveChainIds(next).map(id=>next.blocks[id]).find(b=>b?.kind==='prompt_positive');
      if (positive) {
        if (arch==='illustrious' || positive.arch==='illustrious') {
          const existingTags=Array.isArray(positive.params.tags)
            ? positive.params.tags.map(t=>String(t).trim()).filter(Boolean)
            : String(positive.params.text ?? '').split(/[,，\n]+/).map(t=>t.trim()).filter(Boolean);
          const seen=new Set(existingTags.map(t=>t.toLowerCase()));
          const words=item.triggerWords.map(t=>t.trim()).filter(t=>t && !seen.has(t.toLowerCase()));
          if (words.length) next=updateBlockParam(next,positive.id,'tags',[...existingTags,...words]);
        } else {
          const old=String(positive.params.text || (Array.isArray(positive.params.tags) ? positive.params.tags.join(', ') : ''));
          const words=item.triggerWords.filter(t=>!old.toLowerCase().includes(t.toLowerCase()));
          next=updateBlockParam(next,positive.id,'text',[old,...words].filter(Boolean).join(', '));
        }
      }
      this.recordAuthoritativeHostSnapshot(result.workspace,result.workspaceRevision);
      this.syncedBaselineWorkspace=result.workspace;
      this.syncedBaselineRevision=result.workspaceRevision ?? 0;
      this.applyLesson(next,'挂载本机 LoRA 和触发词');
      return true;
    } catch(error) { this.notifyStatus(String(error)); return false; }
  }

  async inspectLocal(arch:ModelArch) {
    if (!this.transport.inspectLocal) throw new Error('当前宿主不支持本机自省');
    return this.transport.inspectLocal(arch);
  }

  async exportColabBundle() {
    const session = this.training.session;
    if (!session?.gridConfirmed || !this.transport.exportColabBundle) throw new Error('请先完成上方人工网格筛图确认');
    return this.transport.exportColabBundle(session.sessionId);
  }

  protected async awaitCanvasSync() {
    // Let the normal revision-aware PUT finish before the host captures the active shot.
    for (let i=0; i<200 && (this.syncTimer || this.pendingWorkspaceSyncCount); i++)
      await new Promise(resolve=>setTimeout(resolve,25));
    if (this.conflictDraft || this.pendingWorkspaceSyncCount || this.syncTimer || this.hasUncommittedLocalWorkspaceEdits())
      throw new Error('画布尚未完成同步，请处理冲突或稍后重试');
  }

  async renderParallax(blockId:string) {
    try {
      await this.awaitCanvasSync();
      const p = this.workspace.blocks[blockId]?.params;
      if (!p || p.engineMode !== 'parallax_25d' || !this.transport.renderParallax) throw new Error('请先选择视差引擎');
      const entryId=this.selectedGalleryEntryId ??
        this.gallery.entries.find(g=>g.jobId===this.selectedStageJobId)?.entryId;
      if (!p.sourceImagePath && !entryId) throw new Error('请上传起始图或选择一张画廊成图');
      const id = await this.transport.renderParallax({...p, ...(!p.sourceImagePath && {entryId})});
      await this.refreshGallery();
      this.selectGalleryArtworkOnStage(id);
    } catch (error) { this.notifyStatus(String(error)); }
  }
  get hasAnimaticTextExport(): boolean {
    return typeof this.transport.exportAnimaticText === 'function';
  }

  async requestAnimaticText(options: AnimaticTextOptions, signal: AbortSignal) {
    const send = this.transport.exportAnimaticText;
    if (!send) throw new Error('当前宿主不支持 Animatic 文本导出。');
    const { workspace, storyboard, syncedBaselineRevision: revision } = this;
    const stable = () => revision > 0 && this.syncedBaselineRevision === revision && this.hostWorkspaceRevision === revision &&
      this.workspace === workspace && this.storyboard === storyboard && !this.conflictDraft && !this.syncTimer &&
      !this.pendingWorkspaceSyncCount && !this.hasUncommittedLocalWorkspaceEdits();
    if (!storyboard || !stable() || !storyboard.tabs.some(tab =>
      tab.tabId === storyboard.activeTabId && tab.workspace.workspaceId === workspace.workspaceId)) {
      throw new Error('当前分镜未同步，请确认画布状态后再导出。');
    }
    const tabs = [...options.tabIds];
    if (!tabs.length || tabs.length > 24 || new Set(tabs).size !== tabs.length || tabs.some(id =>
      !storyboard.tabs.some(tab => tab.tabId === id && tab.status === 'succeeded' && tab.lastGalleryEntryId))) {
      throw new Error('请选择已有完成成图的分镜。');
    }
    signal.throwIfAborted();
    const files = await send.call(this.transport, {
      ...options, tabIds: tabs, workspaceId: workspace.workspaceId, workspaceRevision: revision,
    }, signal);
    signal.throwIfAborted();
    if (!stable()) throw new Error('导出期间分镜已变化，请重新选择；未下载文件。');
    return files;
  }

  // This is independent of the existing EP draft and single-recipe actions.
  private cspackBusy = false;
  private readonly cspackReviews = new WeakMap<CspackPreview, { ticket: string; valid(): boolean }>();

  get hasCspackExport(): boolean {
    return !this.epClosed && !!cspackEndpoint(this.getRuntimeBridge()) &&
      !!this.transport.prepareCspackExport && !!this.transport.confirmCspackExport;
  }

  async reviewCspackExport(signal: AbortSignal): Promise<CspackPreview> {
    const send = this.transport.prepareCspackExport;
    const { workspace, storyboard: board, syncedBaselineRevision: workspaceRevision,
      localWorkspaceVersion: version, localUserEditSeq: edit } = this;
    const valid = () => !signal.aborted && this.hasCspackExport && this.workspace === workspace &&
      this.storyboard === board && this.localWorkspaceVersion === version && this.localUserEditSeq === edit &&
      workspaceRevision > 0 && this.syncedBaselineRevision === workspaceRevision &&
      this.hostWorkspaceRevision === workspaceRevision && !this.conflictDraft && !this.syncTimer &&
      !this.pendingWorkspaceSyncCount && !this.hasUncommittedLocalWorkspaceEdits();
    const stale = '画布或分镜未同步，请重新核对。';
    if (!send || !board || !valid() || this.storyboardBusy || this.cspackBusy) throw new Error(stale);
    const active = board.tabs.filter(t => t.tabId === board.activeTabId);
    const owned = board.tabs.filter(t => t.workspace.workspaceId === workspace.workspaceId);
    if (active.length !== 1 || owned.length !== 1 || active[0] !== owned[0]) throw new Error(stale);
    const scope = { workspaceId: workspace.workspaceId, workspaceRevision, activeTabId: board.activeTabId };
    const issued = this.now();
    this.cspackBusy = true;
    try {
      const r = await send.call(this.transport, scope, signal);
      const now = this.now();
      if (!valid() || now < issued || now >= r.expiresAt || r.expiresAt > now + 60_000 ||
          r.count !== 1 || r.scope.workspaceId !== scope.workspaceId || r.scope.workspaceRevision !== workspaceRevision ||
          r.scope.activeTabId !== scope.activeTabId) throw new Error(stale);
      const preview = Object.freeze({ count: 1, scope: Object.freeze(scope), expiresAt: r.expiresAt }) satisfies CspackPreview;
      this.cspackReviews.set(preview, { ticket: r.ticket,
        valid: () => valid() && this.now() >= issued && this.now() < preview.expiresAt });
      signal.addEventListener('abort', () => this.cspackReviews.delete(preview), { once: true });
      return preview;
    } finally { this.cspackBusy = false; }
  }

  async confirmCspackDownload(preview: CspackPreview, confirmed: true, signal: AbortSignal) {
    const send = this.transport.confirmCspackExport;
    const proof = this.cspackReviews.get(preview);
    this.cspackReviews.delete(preview); // No retry, even if the response disappears.
    const stale = '配方包核对已失效，未下载文件。';
    if (confirmed !== true || !proof?.valid() || !send || signal.aborted || this.storyboardBusy || this.cspackBusy) {
      throw new Error(stale);
    }
    this.cspackBusy = true;
    try {
      const data = await send.call(this.transport, proof.ticket, signal);
      if (!proof.valid() || signal.aborted) throw new Error(stale);
      return data;
    } finally { this.cspackBusy = false; }
  }

  private readonly cspackImports = new WeakMap<CspackImportPreview, {
    review: CspackImportReview; board: StoryboardState; signal: AbortSignal;
    sameCanvas: () => boolean; valid: () => boolean;
  }>();

  get hasCspackImport(): boolean {
    return !this.epClosed && !!this.transport.storyboard && !!cspackEndpoint(this.getRuntimeBridge());
  }

  async reviewCspackImport(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<CspackImportPreview> {
    const { workspace, storyboard: board, syncedBaselineRevision: revision,
      localWorkspaceVersion: version, localUserEditSeq: edit } = this;
    const bridge = this.getRuntimeBridge();
    const sameCanvas = () => !signal.aborted && this.hasCspackImport && this.getRuntimeBridge() === bridge &&
      this.workspace === workspace && this.localWorkspaceVersion === version && this.localUserEditSeq === edit &&
      revision > 0 && revision === this.syncedBaselineRevision && revision === this.hostWorkspaceRevision &&
      !this.conflictDraft && !this.syncTimer && !this.pendingWorkspaceSyncCount && !this.hasUncommittedLocalWorkspaceEdits();
    const usable = () => sameCanvas() && this.storyboard === board;
    const stale = '画布或分镜未同步，请重新核对。';
    if (!board || !usable() || this.storyboardBusy || this.cspackBusy || !board.tabs.some(tab =>
        tab.tabId === board.activeTabId && tab.workspace.workspaceId === workspace.workspaceId)) throw Error(stale);
    const issued = this.now();
    this.storyboardBusy = true;
    try {
      const review = await prepareCspackImport(bridge, { workspaceId: workspace.workspaceId, workspaceRevision: revision,
        activeTabId: board.activeTabId }, bytes, signal);
      const valid = () => {
        const now = this.now();
        return usable() && now >= issued && now < review.expiresAt && review.expiresAt - now <= 60_000;
      };
      if (!valid() || review.scope.existingTabs !== board.tabs.length) throw Error(stale);
      const preview = Object.freeze({ scope: review.scope, expiresAt: review.expiresAt, sha256: review.sha256, titles: review.titles });
      this.cspackImports.set(preview, { review, board, signal, sameCanvas, valid });
      signal.addEventListener('abort', () => this.cspackImports.delete(preview), { once: true });
      return preview;
    } finally { this.storyboardBusy = false; }
  }

  cspackImportTimeLeft(preview: CspackImportPreview): number {
    return this.cspackImports.get(preview)?.valid() ? Math.max(0, preview.expiresAt - this.now()) : 0;
  }

  async saveCspackDrafts(preview: CspackImportPreview, confirmed: true): Promise<'stale' | 'created' | 'unknown'> {
    const proof = this.cspackImports.get(preview), list = this.transport.storyboard;
    this.cspackImports.delete(preview);
    if (confirmed !== true || !proof?.valid() || !list || this.storyboardBusy || this.cspackBusy) return 'stale';
    this.storyboardBusy = true;
    try {
      let ids: string[] | undefined;
      try { ids = await confirmCspackImport(this.getRuntimeBridge(), proof.review, proof.signal); }
      catch { /* The response can disappear after commit; never repeat this POST. */ }
      if (!proof.sameCanvas()) return 'unknown';
      const board = proof.board, activeTabId = preview.scope.activeTabId;
      const prefix = (tabs: StoryboardState['tabs']) => board.tabs.every((t, i) => tabs[i]?.tabId === t.tabId);
      if (this.storyboard === board) {
        const fresh = await list.call(this.transport, 'list', { epDraftRefresh: true });
        if (proof.sameCanvas() && this.storyboard === board && fresh.ok && fresh.activeTabId === activeTabId &&
          Array.isArray(fresh.tabs) && fresh.tabs.length <= 24 && prefix(fresh.tabs) &&
          fresh.tabs.some(t => t.tabId === activeTabId && t.workspace.workspaceId === preview.scope.workspaceId)) {
          this.storyboard = { activeTabId, tabs: fresh.tabs };
          this.emit();
        }
      }
      const current = this.storyboard;
      if (!proof.sameCanvas() || !current || !ids || current.activeTabId !== activeTabId || !prefix(current.tabs) ||
        current.tabs.length !== board.tabs.length + ids.length) return 'unknown';
      return ids.every((id, index) => {
        const tab = current.tabs[board.tabs.length + index];
        return tab?.tabId === id && tab.titleZh === preview.titles[index] && tab.importReview === 'cspack' &&
          tab.status === 'draft' && !tab.lastJobId && !tab.lastGalleryEntryId && tab.workspace.gateMode === 'review_first' &&
          tab.workspace.blocks[tab.workspace.rootHatId]?.params.gateMode === 'review_first';
      }) ? 'created' : 'unknown';
    } catch { return 'unknown'; }
    finally { this.storyboardBusy = false; }
  }

  private storyboardBusy = false;
  // Never put tickets, source bytes or descriptor claims in the store snapshot.
  protected epClosed = false;
  private readonly epReviews = new WeakMap<EpDraftPreview, {
    ticket: string; issued: number; board: StoryboardState;
    usable: () => boolean; sameCanvas: () => boolean;
  }>();

  get hasEpDraftReview(): boolean {
    return !this.epClosed && !!epEndpoint(this.getRuntimeBridge()) && !!this.transport.prepareEpDrafts &&
      !!this.transport.confirmEpDrafts && !!this.transport.storyboard;
  }

  async requestEpDraftReview(bytes: Uint8Array, format: EpDescriptorFormat, signal: AbortSignal): Promise<EpDraftPreview> {
    const send = this.transport.prepareEpDrafts;
    const { workspace, storyboard: board, syncedBaselineRevision: revision, localWorkspaceVersion: version } = this;
    const edit = this.localUserEditSeq;
    const sameCanvas = () => this.hasEpDraftReview && this.workspace === workspace && version === this.localWorkspaceVersion &&
      edit === this.localUserEditSeq && revision > 0 && revision === this.hostWorkspaceRevision &&
      revision === this.syncedBaselineRevision && !this.conflictDraft && !this.syncTimer &&
      !this.pendingWorkspaceSyncCount && !this.hasUncommittedLocalWorkspaceEdits();
    const usable = () => !signal.aborted && sameCanvas() && this.storyboard === board;
    // Unlike generic board operations, preparation cannot flush pending edits or activate a tab.
    if (!send || this.storyboardBusy || !board || !usable() || !bytes.length || bytes.length > EP_DESCRIPTOR_MAX_BYTES ||
        !board.tabs.some(tab => tab.tabId === board.activeTabId && tab.workspace.workspaceId === workspace.workspaceId)) {
      throw new Error('请先同步当前画布和分镜。');
    }
    let raw = '';
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const issued = this.now();
    this.storyboardBusy = true;
    try {
      const { ticket, ...details } = await send.call(this.transport, {
        format, descriptorBase64: btoa(raw), workspaceId: workspace.workspaceId,
        workspaceRevision: revision, activeTabId: board.activeTabId,
      }, signal);
      const { scope, expiresAt } = details, now = this.now();
      if (!usable() || scope.workspaceId !== workspace.workspaceId || scope.workspaceRevision !== revision ||
          scope.activeTabId !== board.activeTabId || scope.existingTabs !== board.tabs.length ||
          !(now >= issued && now < expiresAt && expiresAt - now <= 120_000)) {
        throw new Error('核对期间分镜或时钟已变化。');
      }
      const review = Object.freeze(details);
      this.epReviews.set(review, { ticket, issued, board, sameCanvas, usable });
      signal.addEventListener('abort', () => this.epReviews.delete(review), { once: true });
      return review;
    } finally { this.storyboardBusy = false; }
  }

  epReviewTimeLeft(review: EpDraftPreview): number {
    const proof = this.epReviews.get(review), now = this.now();
    return proof?.usable() && now >= proof.issued && now < review.expiresAt ? review.expiresAt - now : 0;
  }

  async confirmEpDraftReview(review: EpDraftPreview, confirmed: true): Promise<'stale' | 'created' | 'unknown'> {
    const proof = this.epReviews.get(review), send = this.transport.confirmEpDrafts, list = this.transport.storyboard;
    const valid = confirmed === true && !this.storyboardBusy && this.epReviewTimeLeft(review) > 0;
    this.epReviews.delete(review); // Fail closed on a double click, rejection, timeout or lost reply.
    if (!valid || !proof || !send || !list) return 'stale';
    const { board, sameCanvas } = proof, { activeTabId, workspaceId } = review.scope;
    this.storyboardBusy = true;
    try {
      let receipt: EpDraftReceipt | undefined;
      try { receipt = await send.call(this.transport, proof.ticket); } catch { /* Never retry the POST. */ }
      // An authoritative SSE may already have won. Never overwrite a newer board with an older GET.
      if (sameCanvas() && this.storyboard === board) {
        const fresh = await list.call(this.transport, 'list', { epDraftRefresh: true });
        if (sameCanvas() && this.storyboard === board && fresh.ok && fresh.activeTabId === activeTabId &&
            Array.isArray(fresh.tabs) && fresh.tabs.length <= 24 &&
            fresh.tabs.some(tab => tab.tabId === activeTabId && tab.workspace.workspaceId === workspaceId) &&
            board.tabs.every((tab, index) => fresh.tabs?.[index]?.tabId === tab.tabId)) {
          this.storyboard = { activeTabId, tabs: fresh.tabs };
          this.emit();
        }
      }
      const current = this.storyboard;
      if (!sameCanvas() || !current || current.activeTabId !== activeTabId || receipt?.activeTabId !== activeTabId ||
          receipt.createdTabIds.length !== review.count || current.tabs.length !== board.tabs.length + review.count ||
          !board.tabs.every((tab, index) => current.tabs[index]?.tabId === tab.tabId)) return 'unknown';
      const created = receipt.createdTabIds;
      return review.rows.every((row, index) => {
        const tab = current.tabs[board.tabs.length + index];
        return tab && tab.tabId === created[index] && tab.shotCode === 'Tab ' + row.slot && tab.titleZh === row.title &&
          tab.workspace.gateMode === 'review_first' && tab.status === 'draft' && !tab.lastJobId && !tab.lastGalleryEntryId;
      }) ? 'created' : 'unknown';
    } catch { return 'unknown'; }
    finally { this.storyboardBusy = false; }
  }


  async manageStoryboard(route: Parameters<NonNullable<import('./studio-types.js').StudioTransport['storyboard']>>[0],
    body: Record<string,unknown> = {},
    onResult?:(result:Awaited<ReturnType<NonNullable<import('./studio-types.js').StudioTransport['storyboard']>>>)=>void) {
    if (this.storyboardBusy) return false;
    this.storyboardBusy = true;
    try {
      if (!this.transport.storyboard) throw new Error('当前宿主不支持分镜');
      if (route === 'run-batch' && body.userApproved !== true) throw new Error('请先确认串行批跑清单');
      const previous = this.storyboard?.activeTabId;
      if (route !== 'list') await this.awaitCanvasSync();
      if (previous !== this.storyboard?.activeTabId) throw new Error('当前镜头已切换，请重新确认');
      const result = await this.transport.storyboard(route,body);
      if (!result.ok || result.accepted === false) throw new Error(result.error ?? result.status ?? '分镜操作失败');
      if (result.tabs && result.activeTabId) {
        this.storyboard = {tabs:result.tabs,activeTabId:result.activeTabId};
        const next = result.tabs.find(t=>t.tabId===result.activeTabId);
        if (next && route !== 'list' && (previous !== next.tabId || (route==='align-bpm-timeline' && body.applyToTabs===true))) {
          if (this.hasUncommittedLocalWorkspaceEdits()) {
            await this.syncWorkspaceFromHost();
            throw new Error('切镜期间画布已编辑，请检查同步状态');
          }
          this.past = [];
          this.future = [];
          this.dismissUndoToast();
          this.adoptAuthoritativeWorkspace(next.workspace);
          this.selectedBlockId = null;
          if (next.lastGalleryEntryId) this.selectGalleryArtworkOnStage(next.lastGalleryEntryId);
          else this.selectStageJob(next.lastJobId);
          await this.syncWorkspaceFromHost();
        }
        this.emit();
      }
      onResult?.(result);
      this.notifyStatus(route==='run-batch' ? '已加入串行队列' : (route==='export-ecosystem'||route==='export-project-asset') ? '资产已导出' : '分镜已同步');
      return true;
    } catch (error) {
      this.notifyStatus(String(error));
      return false;
    } finally { this.storyboardBusy = false; }
  }
}
