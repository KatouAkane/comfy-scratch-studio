import { EP_DESCRIPTOR_MAX_BYTES, type EpDescriptorFormat } from '../../shared/ep-visual-plan.js';
import type { StoryboardState } from '../../shared/types.js';
import type { CspackExportReview, EpDraftReceipt, EpDraftReview } from './studio-types.js';
import { cspackEndpoint, confirmCspackImport, prepareCspackImport, type CspackImportReview } from './cspack-transport.js';
import { epEndpoint } from './ep-draft-transport.js';
import { macroInstance, unpackMacroGroupInWorkspace } from '../../compiler/macro-expander.js';
import { canApplySanitizedWorkflow, inspectAndSanitizeWildWorkflow } from '../../compiler/index.js';
import {
  hydrateCuratedModelPacks,
  type BatchSweepCellRuntime,
  type BatchSweepMode,
  type BatchSweepPlanRequest,
  type BatchSweepPreviewResult,
  type BatchSweepSnapshot,
  type BootstrapJobSnapshot,
  type ComfyScratchPublicSettings,
  type CustomNodeJobSnapshot,
  type CustomStylePresetRecord,
  type DeadlockRecoveryOffer,
  type EnvironmentDiagnosticReport,
  type GalleryArtworkRecord,
  type HealthSnapshotPayload,
  type LoraDownloadProgressPayload,
  type LoraSearchResultPayload,
  type ModelArch,
  type ProxyProbeStatus,
  type QueueJobRecord,
  type ScratchWorkspaceAst,
  type SeedDrawCount,
  type SseEventEnvelope,
  type TrainingSessionSnapshot,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
  type WorkflowInspectionReport,
} from '../../shared/index.js';
import type {
  ConfigureLiveSketchRequest, LiveSketchMode, LiveSketchResult, LiveSketchState,
  OfferLiveSketchFrameRequest, OfferLiveSketchFrameResult,
} from '../../shared/live-sketch-types.js';
import type { AnimaticTextOptions, IdlePolicyView } from './studio-types.js';
import * as workspaceOps from './workspace-ops.js';
import { GalleryStore } from './gallery-store.js';
import { makeWorkflowDoctorUpload, workflowDoctorTextFits, WORKFLOW_DOCTOR_SOURCE_TTL_MS,
  type WorkflowDoctorInput, type WorkflowDoctorUpload } from './workflow-doctor-source.js';

export * from './studio-types.js';
export * from './host-transport.js';
export { LEARNING_MODE_STORAGE_KEY } from './studio-defaults.js';
export { applyInpaintRefineIntentHints } from './refine-hints.js';
export { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';

export type EpDraftPreview = Omit<EpDraftReview, 'ticket'>;
export type CspackPreview = Omit<CspackExportReview, 'ticket'>;
export type CspackImportPreview = Omit<CspackImportReview, 'ticket'>;

interface WorkflowDoctorOrigin {
  readonly epoch: number;
  readonly source: WorkflowDoctorUpload | null;
  readonly report: WorkflowInspectionReport;
  readonly expiresAt: number;
}

export class StudioStore extends GalleryStore {
  private workflowDoctorOrigin: WorkflowDoctorOrigin | null = null;
  private workflowDoctorOriginTimer: ReturnType<typeof setTimeout> | null = null;
  private workflowDoctorEpoch = 0;
  private workflowDoctorApplying = false;
  private workflowDoctorDisposed = false;
  private readonly recipes = new Map<string,Promise<GalleryArtworkRecord>>();
  private readonly sketchListeners = new Set<(state: LiveSketchState | null) => void>();

  get hasLiveSketchTransport(): boolean {
    return !!this.transport.configureLiveSketch && !!this.transport.offerLiveSketchFrame;
  }

  subscribeLiveSketch(listener: (state: LiveSketchState | null) => void): () => void {
    this.sketchListeners.add(listener);
    return () => { this.sketchListeners.delete(listener); };
  }

  private notifyLiveSketch(state: LiveSketchState | null): void {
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

  private async awaitCanvasSync() {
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

  private healthPending=false;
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
  private epClosed = false;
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

  /* ------------------------------------------------------------------------ */
  /* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio                */
  /* ------------------------------------------------------------------------ */

  openSweepDrawer(tab?: BatchSweepMode): void {
    const inferredTab: BatchSweepMode =
      tab ?? (this.sweep.activeSweep?.mode === 'xy_grid' ? 'xy_grid' : this.sweep.activeTab);
    this.sweep = {
      ...this.sweep,
      open: true,
      activeTab: inferredTab,
      unreadAgentDraftCount: 0,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshSweepStatus();
  }

  closeSweepDrawer(): void {
    if (!this.sweep.open) return;
    this.sweep = {
      ...this.sweep,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
  }

  setSweepDrawerTab(tab: BatchSweepMode): void {
    if (this.sweep.activeTab === tab) return;
    this.sweep = {
      ...this.sweep,
      activeTab: tab,
      preview: null,
      lastErrorZh: null,
    };
    this.emit();
  }

  async refreshSweepStatus(): Promise<void> {
    if (!this.transport.fetchSweepStatus) return;
    try {
      const res = await this.transport.fetchSweepStatus();
      if (res.ok && res.sweep !== undefined) {
        this.sweep = {
          ...this.sweep,
          activeSweep: res.sweep,
        };
        this.emit();
      }
    } catch {
      // keep existing snapshot
    }
  }

  async previewBatchSweep(request: BatchSweepPlanRequest): Promise<BatchSweepPreviewResult | null> {
    if (!this.transport.previewBatchSweep) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持全格红线预检' };
      this.emit();
      return null;
    }
    this.sweep = { ...this.sweep, isPreviewing: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.previewBatchSweep({
        ...request,
        workspace: request.workspace ?? this.workspace,
      });
      if (res.ok && res.preview) {
        this.sweep = {
          ...this.sweep,
          isPreviewing: false,
          preview: res.preview,
          lastErrorZh: res.preview.ok ? null : res.preview.summaryZh,
        };
        this.emit();
        return res.preview;
      }
      this.sweep = {
        ...this.sweep,
        isPreviewing: false,
        lastErrorZh: res.error ?? '批次预检失败',
      };
      this.emit();
      return null;
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        isPreviewing: false,
        lastErrorZh: err instanceof Error ? err.message : '批次预检异常',
      };
      this.emit();
      return null;
    }
  }

  async startBatchSweep(params: {
    readonly request?: BatchSweepPlanRequest;
    readonly sweepId?: string;
    readonly userApproved?: boolean;
  }): Promise<boolean> {
    if (!this.transport.startBatchSweep) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持启动串行批次' };
      this.emit();
      return false;
    }
    this.sweep = { ...this.sweep, isSubmitting: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.startBatchSweep({
        ...(params.request
          ? { request: { ...params.request, workspace: params.request.workspace ?? this.workspace } }
          : {}),
        ...(params.sweepId ? { sweepId: params.sweepId } : {}),
        userApproved: params.userApproved !== false,
      });

      if (res.ok && res.sweep) {
        this.sweep = {
          ...this.sweep,
          isSubmitting: false,
          activeSweep: res.sweep,
          ...(res.preview ? { preview: res.preview } : {}),
          unreadAgentDraftCount: 0,
          lastErrorZh: null,
        };
        this.flashStatus(
          res.sweep.status === 'draft_awaiting_approval'
            ? `已创建「${res.sweep.titleZh}」草案（${res.sweep.totalCells} 格），待确认启动`
            : `已启动「${res.sweep.titleZh}」（${res.sweep.totalCells} 格 · batch_size=1 串行安全）`,
        );
        this.emit();
        return true;
      }

      this.sweep = {
        ...this.sweep,
        isSubmitting: false,
        ...(res.preview ? { preview: res.preview } : {}),
        lastErrorZh: res.error ?? '启动串行批次被安全红线拦截',
      };
      this.flashStatus(res.error ?? '启动串行批次失败');
      this.emit();
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '启动串行批次异常';
      this.sweep = { ...this.sweep, isSubmitting: false, lastErrorZh: msg };
      this.flashStatus(msg);
      this.emit();
      return false;
    }
  }

  async quickSeedDraw(
    count: SeedDrawCount,
    targetQueue: 'normal' | 'idle' = 'normal',
  ): Promise<boolean> {
    this.sweep = {
      ...this.sweep,
      activeTab: 'seed_draw',
      lastErrorZh: null,
    };
    this.emit();
    return await this.startBatchSweep({
      request: {
        mode: 'seed_draw',
        seedDrawCount: count,
        targetQueue,
        generatePoster: true,
        workspace: this.workspace,
      },
      userApproved: true,
    });
  }

  async cancelBatchSweep(sweepId?: string): Promise<void> {
    if (!this.transport.cancelBatchSweep) return;
    try {
      const res = await this.transport.cancelBatchSweep(sweepId ?? this.sweep.activeSweep?.sweepId);
      if (res.ok) {
        this.sweep = {
          ...this.sweep,
          activeSweep: res.sweep ?? this.sweep.activeSweep,
          lastErrorZh: null,
        };
        this.flashStatus('已停止剩余格并释放串行批次显存');
        this.emit();
      } else if (res.error) {
        this.sweep = { ...this.sweep, lastErrorZh: res.error };
        this.emit();
      }
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        lastErrorZh: err instanceof Error ? err.message : '停止批次失败',
      };
      this.emit();
    }
  }

  async applySweepCell(cellIndex: number, sweepId?: string): Promise<boolean> {
    if (!this.transport.applySweepCell) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持采纳单元格参数' };
      this.emit();
      return false;
    }
    try {
      const res = await this.transport.applySweepCell({
        cellIndex,
        ...(sweepId ? { sweepId } : this.sweep.activeSweep?.sweepId ? { sweepId: this.sweep.activeSweep.sweepId } : {}),
      });
      if (!res.ok || !res.workspace) {
        this.sweep = { ...this.sweep, lastErrorZh: res.error ?? '采纳该格参数失败' };
        this.emit();
        return false;
      }
      if (typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0) {
        this.recordAuthoritativeHostSnapshot(res.workspace, res.workspaceRevision);
      }
      this.lastSyncedUpdatedAt = res.workspace.updatedAt;
      this.commitWorkspace(res.workspace, `采纳批次第 ${cellIndex + 1} 格参数`, {
        syncHost: false,
        markDirty: true,
      });
      this.syncedBaselineWorkspace = res.workspace;
      if (typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0) {
        this.syncedBaselineRevision = res.workspaceRevision;
      }
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      this.pendingEditBaseRevision = null;
      this.sweep = { ...this.sweep, open: false, lastErrorZh: null };
      this.flashStatus(
        `已采纳第 ${cellIndex + 1} 格参数与锁定 Seed (#${res.seed ?? ''}) 回画布（已保持「先审积木再跑」）`,
      );
      this.emit();
      return true;
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        lastErrorZh: err instanceof Error ? err.message : '采纳单元格参数异常',
      };
      this.emit();
      return false;
    }
  }

  previewSweepCellOnStage(cell: BatchSweepCellRuntime): void {
    if (cell.galleryEntryId) {
      this.selectGalleryArtworkOnStage(cell.galleryEntryId);
    } else if (cell.jobId) {
      this.selectStageJob(cell.jobId, 0);
    }
    this.closeSweepDrawer();
  }

  pinSweepCellAsAnchorA(cell: BatchSweepCellRuntime): void {
    if (!cell.outputImageUrl) return;
    const seedToken = String(cell.seed);
    const label = cell.yLabel
      ? `${cell.xLabel} · ${cell.yLabel}`
      : cell.xLabel.includes(seedToken)
        ? cell.xLabel
        : `${cell.xLabel} (#${cell.seed})`;
    this.pinCompareAnchorA({
      sourceId: cell.galleryEntryId ?? cell.jobId ?? `sweep_cell_${cell.cellIndex}`,
      labelZh: `A · ${label}`,
      imageUrl: cell.outputImageUrl,
    });
  }

  /* ------------------------------------------------------------------------ */
  /* T013: Wild .png / .json Workflow Doctor & Redline Sanitizer Actions      */
  /* ------------------------------------------------------------------------ */

  get isApplyingInspectedWorkflow(): boolean { return this.workflowDoctorApplying; }

  private clearWorkflowDoctorOrigin(): void {
    this.workflowDoctorOrigin = null;
    if (this.workflowDoctorOriginTimer !== null) clearTimeout(this.workflowDoctorOriginTimer);
    this.workflowDoctorOriginTimer = null;
  }

  private invalidateWorkflowDoctorIntake(): number {
    this.clearWorkflowDoctorOrigin();
    return ++this.workflowDoctorEpoch;
  }

  openWorkflowDoctorDrawer(): void {
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: true,
      unreadAgentReportCount: 0,
      lastErrorZh: null,
    };
    this.emit();
  }

  closeWorkflowDoctorDrawer(): void {
    if (!this.workflowDoctor.open) return;
    this.invalidateWorkflowDoctorIntake();
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: false,
      isInspecting: false,
      jsonDraftText: '',
      lastErrorZh: null,
    };
    this.emit();
  }

  setWorkflowDoctorJsonDraft(text: string): void {
    if (this.workflowDoctorApplying) return;
    this.invalidateWorkflowDoctorIntake();
    const fits = workflowDoctorTextFits(text);
    this.workflowDoctor = {
      ...this.workflowDoctor,
      isInspecting: false,
      jsonDraftText: fits ? text : '',
      lastErrorZh: fits ? null : '工作流文本超过 25 MiB，未保留草稿。',
    };
    this.emit();
  }

  async inspectWildWorkflowInput(params: WorkflowDoctorInput): Promise<WorkflowInspectionReport | null> {
    if (this.workflowDoctorApplying || this.workflowDoctorDisposed) return null;
    const epoch = this.invalidateWorkflowDoctorIntake();
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: true,
      isInspecting: true,
      report: null,
      jsonDraftText: '',
      unreadAgentReportCount: 0,
      lastErrorZh: null,
    };
    this.emit();

    let source: WorkflowDoctorUpload;
    try {
      source = await makeWorkflowDoctorUpload(params);
    } catch {
      if (epoch === this.workflowDoctorEpoch) {
        this.workflowDoctor = { ...this.workflowDoctor, isInspecting: false,
          lastErrorZh: '请选择有效且不超过 25 MiB 的 PNG 或 JSON 工作流。' };
        this.emit();
      }
      return null;
    }
    if (epoch !== this.workflowDoctorEpoch) return null;
    try {
      let report: WorkflowInspectionReport;
      if (this.transport.inspectWorkflow) {
        const response = await this.transport.inspectWorkflow({ ...source, includeDecompileReview: true });
        if (epoch !== this.workflowDoctorEpoch) return null;
        if (!response.ok || !response.report || response.appliedToWorkspace === true) throw Error('inspection');
        report = response.report;
      } else {
        const installedCustomNodeIds = this.env.customNodes
          .filter(node => node.state === 'installed_enabled').map(node => node.nodeId);
        const input = 'jsonText' in source
          ? { kind: 'json_text' as const, jsonText: source.jsonText, filename: source.filename }
          : { kind: 'bytes' as const, bytes: Uint8Array.from(atob(source.dataBase64), c => c.charCodeAt(0)),
            filename: source.filename };
        report = inspectAndSanitizeWildWorkflow(input, { installedCustomNodeIds, includeDecompileReview: true });
      }
      if (epoch !== this.workflowDoctorEpoch) return null;
      this.workflowDoctor = { ...this.workflowDoctor, isInspecting: false, report, lastErrorZh: null };
      if (report.decompileReview && canApplySanitizedWorkflow(report).allowed) {
        const expiresAt = Date.now() + WORKFLOW_DOCTOR_SOURCE_TTL_MS;
        this.workflowDoctorOrigin = { epoch, source: this.transport.inspectWorkflow ? source : null, report, expiresAt };
        this.workflowDoctorOriginTimer = setTimeout(() => {
          if (this.workflowDoctorOrigin?.epoch !== epoch) return;
          this.clearWorkflowDoctorOrigin();
          this.emit();
        }, WORKFLOW_DOCTOR_SOURCE_TTL_MS);
      }
      this.emit();
      return report;
    } catch {
      if (epoch === this.workflowDoctorEpoch) {
        this.workflowDoctor = { ...this.workflowDoctor, isInspecting: false,
          lastErrorZh: '无法体检工作流，请检查 PNG 或 JSON 格式后重试。' };
        this.emit();
      }
      return null;
    }
  }

  get workflowDoctorApplyBlockReason(): string | null {
    if (this.workflowDoctorApplying) return '正在向宿主申请导入。';
    if (this.workflowDoctor.isInspecting) return '请先等待工作流体检完成。';
    const report = this.workflowDoctor.report;
    if (!report?.decompileReview) return '缺少完整工作流审查，请重新选择原文件或粘贴原 JSON。';
    const decision = canApplySanitizedWorkflow(report);
    if (!decision.allowed) return decision.reasonZh;
    const origin = this.workflowDoctorOrigin;
    if (!this.workflowDoctor.open || !origin || origin.report !== report || origin.expiresAt <= Date.now()) {
      return '仅能应用本次体检的原文件。请重新选择文件或粘贴原 JSON。';
    }
    if (!this.transport.inspectWorkflow && (this.transport.putWorkspace || this.transport.fetchWorkspace)) {
      return '此宿主未提供已校验的应用接口，原画布未修改。';
    }
    return null;
  }

  applyInspectedWorkflowToCanvas(): boolean | Promise<boolean> {
    if (this.workflowDoctorApplyBlockReason) return false;
    const origin = this.workflowDoctorOrigin;
    if (!origin) return false;
    if (this.transport.inspectWorkflow) return this.applyHostWorkflowDoctorUpload(origin);
    const safe = { ...origin.report.sanitizedWorkspace, gateMode: 'review_first' as const, updatedAt: new Date().toISOString() };
    const compiled = this.compileForDevice(safe);
    const decision = canApplySanitizedWorkflow(origin.report, compiled);
    this.clearWorkflowDoctorOrigin();
    if (!decision.allowed) {
      this.workflowDoctor = { ...this.workflowDoctor, lastErrorZh: decision.reasonZh };
      this.emit();
      return false;
    }
    this.commitWorkspace(safe, '导入清洗工作流', {
      syncHost: false, markDirty: true, showUndoToastMessage: '已导入积木工作流（先审再跑，可撤销）',
    });
    this.closeWorkflowDoctorDrawer();
    return true;
  }

  private async applyHostWorkflowDoctorUpload(origin: WorkflowDoctorOrigin): Promise<boolean> {
    this.workflowDoctorApplying = true;
    this.emit();
    try {
      await this.awaitCanvasSync();
      if (this.workflowDoctorOrigin !== origin || !origin.source || origin.expiresAt <= Date.now() || !this.workflowDoctor.open) return false;
      this.clearWorkflowDoctorOrigin(); // Single-use; a failure must be re-inspected, never retried via PUT.
      const prevWorkspace = this.workspace;
      const prevUserEditSeq = this.localUserEditSeq;
      const response = await this.transport.inspectWorkflow?.({ ...origin.source, applyToWorkspace: true });
      const next = response?.workspace;
      const revision = response?.workspaceRevision;
      const compiled = response?.compiled;
      if (!response?.ok || response.appliedToWorkspace !== true || !response.report?.decompileReview || !next ||
          typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0 ||
          next.schemaVersion !== 1 || next.gateMode !== 'review_first' ||
          next.blocks?.[next.rootHatId]?.params.gateMode !== 'review_first' ||
          !compiled || !canApplySanitizedWorkflow(response.report, compiled).allowed) {
        throw Error('host');
      }
      if (this.workflowDoctorDisposed) return false;
      // SSE may already have delivered this revision, or a racing newer edit. Never perform another PUT here.
      const noLocalRace = this.localUserEditSeq === prevUserEditSeq && !this.hasUncommittedLocalWorkspaceEdits() &&
        this.syncTimer === null && this.pendingWorkspaceSyncCount === 0 && this.activeRefineRequestCount === 0;
      if (revision >= this.hostWorkspaceRevision) {
        if (noLocalRace && revision > this.syncedBaselineRevision) {
          this.adoptAuthoritativeWorkspace(next, { workspaceRevision: revision, compiled });
        } else {
          this.recordAuthoritativeHostSnapshot(next, revision);
        }
        if (noLocalRace && this.syncedBaselineRevision === revision && this.workspace.workspaceId === next.workspaceId &&
            this.workspace.updatedAt === next.updatedAt && prevWorkspace !== this.workspace) {
          this.compiled = compiled;
          this.past = [...this.past.slice(-(this.maxUndo - 1)),
            { workspace: prevWorkspace, labelZh: '导入清洗工作流', timestamp: Date.now() }];
          this.future = [];
          this.showUndoToast('已导入积木工作流（先审再跑，可撤销）');
        }
      }
      if (origin.epoch === this.workflowDoctorEpoch) this.closeWorkflowDoctorDrawer();
      return true;
    } catch {
      if (origin.epoch === this.workflowDoctorEpoch) {
        this.clearWorkflowDoctorOrigin();
        this.workflowDoctor = { ...this.workflowDoctor,
          lastErrorZh: '宿主未确认导入。请检查画布状态，重新体检后再试。' };
      }
      return false;
    } finally {
      this.workflowDoctorApplying = false;
      if (!this.workflowDoctorDisposed) this.emit();
    }
  }

  applyServerEnvelope(envelope: SseEventEnvelope): void {
    const payload = envelope.payload as Record<string, unknown> | null;
    if (!payload) return;

    if (envelope.type === 'sketch_state') {
      if ('state' in payload) this.notifyLiveSketch(payload.state as LiveSketchState | null);
      return;
    }

    if (envelope.type === 'snapshot') {
      if (payload.health && typeof payload.health === 'object') {
        const nextHealth = payload.health as HealthSnapshotPayload;
        const changedDevice=nextHealth.remoteCompute?.baseUrlRedacted!==this.health.remoteCompute?.baseUrlRedacted ||
          nextHealth.remoteCompute?.backend!==this.health.remoteCompute?.backend || nextHealth.remoteCompute?.vramTotalBytes!==this.health.remoteCompute?.vramTotalBytes;
        this.health = nextHealth;
        if(changedDevice) this.compiled=this.compileForDevice(this.workspace);
        if(nextHealth.pendingRemoteConnection && !this.healthPending) this.openEnvDrawer({tab:'remote'});
        this.healthPending=!!nextHealth.pendingRemoteConnection;
        if (nextHealth.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(nextHealth.hostCapabilities);
        }
      }
      if (payload.publicSettings && typeof payload.publicSettings === 'object') {
        const incomingSettings = payload.publicSettings as ComfyScratchPublicSettings;
        if (incomingSettings.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(incomingSettings.hostCapabilities);
        }
        this.hostSettings = {
          ...this.hostSettings,
          data: incomingSettings,
        };
      }
      if (Array.isArray(payload.jobs)) {
        this.jobs = payload.jobs as QueueJobRecord[];
      }
      if (Array.isArray(payload.recoveryOffers)) {
        this.recoveryOffers = payload.recoveryOffers as DeadlockRecoveryOffer[];
      }
      if (payload.idleState && typeof payload.idleState === 'object') {
        this.idleState = { ...this.idleState, ...(payload.idleState as Partial<IdlePolicyView>) };
      }
      if (payload.loraProbe && typeof payload.loraProbe === 'object') {
        this.lora = { ...this.lora, proxyProbe: payload.loraProbe as ProxyProbeStatus };
      }
      if (payload.loraSearch && typeof payload.loraSearch === 'object') {
        const prevSearch = payload.loraSearch as Partial<LoraSearchResultPayload>;
        this.lora = {
          ...this.lora,
          ...(typeof prevSearch.query === 'string' ? { query: prevSearch.query } : {}),
          ...(typeof prevSearch.domesticOnly === 'boolean'
            ? { domesticOnly: prevSearch.domesticOnly }
            : {}),
          ...(prevSearch.proxyProbe ? { proxyProbe: prevSearch.proxyProbe } : {}),
          ...(Array.isArray(prevSearch.localMatches)
            ? { localMatches: prevSearch.localMatches }
            : {}),
          ...(Array.isArray(prevSearch.candidates) ? { candidates: prevSearch.candidates } : {}),
          ...(Array.isArray(prevSearch.searchedSources)
            ? { searchedSources: prevSearch.searchedSources }
            : {}),
          ...(Array.isArray(prevSearch.sourceErrors)
            ? { sourceErrors: prevSearch.sourceErrors }
            : {}),
          ...(typeof prevSearch.searchedAt === 'string'
            ? { searchedAt: prevSearch.searchedAt }
            : {}),
        };
      }
      if (payload.trainingSession && typeof payload.trainingSession === 'object') {
        this.training = {
          ...this.training,
          session: payload.trainingSession as TrainingSessionSnapshot,
        };
      }
      if (payload.bootstrapJob && typeof payload.bootstrapJob === 'object') {
        const incomingJob = payload.bootstrapJob as BootstrapJobSnapshot;
        const retainedToken =
          incomingJob.status === 'awaiting_confirmation' &&
          !incomingJob.ticket?.confirmationToken &&
          this.env.job?.jobId === incomingJob.jobId
            ? this.env.job.ticket?.confirmationToken
            : undefined;
        this.env = {
          ...this.env,
          job:
            retainedToken && incomingJob.ticket
              ? { ...incomingJob, ticket: { ...incomingJob.ticket, confirmationToken: retainedToken } }
              : incomingJob,
        };
      }
      if (payload.customNodeJob && typeof payload.customNodeJob === 'object') {
        const incomingNodeJob = payload.customNodeJob as CustomNodeJobSnapshot;
        const retainedToken =
          incomingNodeJob.status === 'awaiting_confirmation' &&
          !incomingNodeJob.ticket?.confirmationToken &&
          this.env.customNodeJob?.jobId === incomingNodeJob.jobId
            ? this.env.customNodeJob.ticket?.confirmationToken
            : undefined;
        this.env = {
          ...this.env,
          customNodeJob:
            retainedToken && incomingNodeJob.ticket
              ? {
                  ...incomingNodeJob,
                  ticket: { ...incomingNodeJob.ticket, confirmationToken: retainedToken },
                }
              : incomingNodeJob,
        };
      }
      if (payload.twinProfiles && typeof payload.twinProfiles === 'object') {
        const tp = payload.twinProfiles as {
          activeProfileId?: TwinGpuProfileId;
          profiles?: readonly TwinGpuProfileSpec[];
        };
        this.env = {
          ...this.env,
          ...(tp.activeProfileId ? { twinActiveProfileId: tp.activeProfileId } : {}),
          ...(Array.isArray(tp.profiles) ? { twinProfiles: tp.profiles } : {}),
        };
      }
      if (Array.isArray(payload.customPresets)) {
        this.customPresets = payload.customPresets as CustomStylePresetRecord[];
      }
      if(payload.storyboard)this.storyboard=payload.storyboard as import('../../shared/types.js').StoryboardState;
      if (Array.isArray(payload.galleryEntries)) {
        this.gallery = {
          ...this.gallery,
          entries: payload.galleryEntries as GalleryArtworkRecord[],
        };
      }
      if ('activeSweep' in payload) {
        this.sweep = {
          ...this.sweep,
          activeSweep: (payload.activeSweep as BatchSweepSnapshot | null) ?? null,
        };
      }
      if (payload.workspace && typeof payload.workspace === 'object') {
        const incoming = payload.workspace as ScratchWorkspaceAst;
        const incomingRev =
          typeof payload.workspaceRevision === 'number' ? payload.workspaceRevision : null;
        this.reconcileIncomingAuthoritativeWorkspace(incoming, incomingRev, 'snapshot');
      }
      this.emit();
      if ('sketchState' in payload) this.notifyLiveSketch(payload.sketchState as LiveSketchState | null);
      return;
    }

    if (envelope.type==='macros_updated' && Array.isArray(payload.customMacros)) {
      this.customMacros=payload.customMacros;
      this.emit();
      return;
    }
    if (envelope.type === 'presets_updated' && Array.isArray(payload.customPresets)) {
      this.customPresets = payload.customPresets as CustomStylePresetRecord[];
      this.emit();
      return;
    }

    if (envelope.type === 'workspace_updated' && payload.workspace && typeof payload.workspace === 'object') {
      const incoming = payload.workspace as ScratchWorkspaceAst;
      const incomingRev =
        typeof payload.workspaceRevision === 'number' ? payload.workspaceRevision : null;
      const source = typeof payload.source === 'string' ? payload.source : undefined;
      const changedIds = Array.isArray(payload.changedBlockIds)
        ? payload.changedBlockIds.filter((id): id is string => typeof id === 'string')
        : [];
      const actionSummaryZh =
        typeof payload.actionSummaryZh === 'string' ? payload.actionSummaryZh : undefined;

      // W3-04 / W3R-03 / W3R-09 / W3R-10: Always save the highest-revision authoritative Host AST & revision
      // as an atomic pair BEFORE deciding whether to defer adoption during in-flight writes!
      const prevHostRev = this.hostWorkspaceRevision;
      if (incomingRev !== null && prevHostRev > 0 && incomingRev < prevHostRev) {
        return;
      }
      if (incomingRev !== null && incomingRev > 0) {
        this.recordAuthoritativeHostSnapshot(incoming, incomingRev);
      }

      if (source === 'agent_approval_request' || payload.awaitingUserApproval === true) {
        if (source !== 'agent_approval_request') {
          this.reconcileIncomingAuthoritativeWorkspace(incoming, incomingRev, 'workspace_updated');
        }
        this.awaitingApprovalNotice = {
          summaryZh:
            actionSummaryZh ??
            '助手已拼好积木。当前需要先审阅，确认后请点「开始出图」。',
          changedBlockIds: changedIds,
          timestamp: Date.now(),
        };
        if (changedIds.length > 0) {
          this.flashHighlight(changedIds);
        }
        this.flashStatus('待人工审阅：请确认高亮积木后点击「生成」');
        this.emit();
        return;
      }

      if (source === 'agent_tool') {
        // W3R6-05: Route `agent_tool` workspace updates through unified reconciliation instead of
        // blindly overwriting uncommitted local edits, then update Agent undo history / highlights / toast!
        const prevWorkspace = this.workspace;
        const agentOutcome = this.reconcileIncomingAuthoritativeWorkspace(
          incoming,
          incomingRev,
          'workspace_updated',
        );
        if (
          agentOutcome === 'adopted' ||
          agentOutcome === 'merged' ||
          agentOutcome === 'conflict_draft'
        ) {
          if (
            this.pendingAgentUpdateNotice &&
            incomingRev !== null &&
            incomingRev >= this.pendingAgentUpdateNotice.revision
          ) {
            this.pendingAgentUpdateNotice = null;
          }
          this.applyAgentWorkspaceSideEffects(agentOutcome, prevWorkspace, {
            changedBlockIds: changedIds,
            ...(actionSummaryZh ? { actionSummaryZh } : {}),
          });
          this.emit();
        } else if (agentOutcome === 'deferred') {
          this.pendingAgentUpdateNotice = {
            revision: incomingRev ?? this.hostWorkspaceRevision,
            changedBlockIds: changedIds,
            ...(actionSummaryZh ? { actionSummaryZh } : {}),
          };
        }
        return;
      }

      const regularOutcome = this.reconcileIncomingAuthoritativeWorkspace(
        incoming,
        incomingRev,
        'workspace_updated',
      );
      if (
        regularOutcome === 'adopted' ||
        regularOutcome === 'merged' ||
        regularOutcome === 'conflict_draft'
      ) {
        this.emit();
      }
      return;
    }

    if (envelope.type === 'job_progress') {
      const nestedJob =
        payload.job && typeof payload.job === 'object'
          ? (payload.job as QueueJobRecord)
          : typeof payload.jobId === 'string'
            ? (payload as unknown as QueueJobRecord)
            : null;
      if (!nestedJob) return;

      const prevJobRecord = this.jobs.find((j) => j.jobId === nestedJob.jobId);
      const newlySucceeded =
        nestedJob.status === 'succeeded' && prevJobRecord?.status !== 'succeeded';
      this.upsertJobRecord(nestedJob);
      if (
        nestedJob.status === 'running' ||
        nestedJob.status === 'submitting' ||
        nestedJob.status === 'succeeded' ||
        this.selectedStageJobId === null
      ) {
        // W3R-08: Auto-selection on generation progress/success routes through unified setStageSelection!
        this.setStageSelection({
          jobId: nestedJob.jobId,
          galleryEntryId: null,
          imageIndex: 0,
          forceBumpVersion: newlySucceeded,
        });
      }
      if (
        (nestedJob.status === 'succeeded' ||
          nestedJob.status === 'failed' ||
          nestedJob.status === 'cancelled' ||
          nestedJob.status === 'deadlocked_terminated') &&
        this.livePreview?.jobId === nestedJob.jobId
      ) {
        this.livePreview = null;
      }
      const nextHealth: HealthSnapshotPayload = {
        ...this.health,
        ...(typeof payload.backendState === 'string'
          ? { backendState: payload.backendState as HealthSnapshotPayload['backendState'] }
          : {}),
        ...(typeof payload.queueDepth === 'number' ? { queueDepth: payload.queueDepth } : {}),
        ...(typeof payload.idleQueueDepth === 'number'
          ? { idleQueueDepth: payload.idleQueueDepth }
          : {}),
      };
      this.health = nextHealth;
      this.emit();
      return;
    }

    if (
      envelope.type === 'preview_frame' &&
      typeof payload.jobId === 'string' &&
      typeof payload.previewDataUrl === 'string'
    ) {
      const jobId = payload.jobId;
      const step = typeof payload.step === 'number' ? payload.step : 0;
      const totalSteps = typeof payload.totalSteps === 'number' ? payload.totalSteps : 12;
      const previewDataUrl = payload.previewDataUrl;

      this.livePreview = {
        jobId,
        step,
        totalSteps,
        previewDataUrl,
        receivedAt: Date.now(),
      };
      const existing = this.jobs.find((j) => j.jobId === jobId);
      if (existing) {
        this.upsertJobRecord({
          ...existing,
          progressStep: step > 0 ? step : existing.progressStep,
          totalSteps: totalSteps > 0 ? totalSteps : existing.totalSteps,
          previewDataUrl,
        });
      }
      // W3R-08: Preview SSE switching stage job routes through unified setStageSelection!
      this.setStageSelection({ jobId, galleryEntryId: null });
      this.emit();
      return;
    }

    if (envelope.type === 'vram_purged') {
      this.flashStatus('已自动释放显存与页文件缓存 (Auto-Purge)');
      this.emit();
      return;
    }

    if (envelope.type === 'watchdog_deadlock') {
      const deadlockedJob =
        payload.job && typeof payload.job === 'object' ? (payload.job as QueueJobRecord) : null;
      if (deadlockedJob) {
        this.upsertJobRecord(deadlockedJob);
        // W3R-08: Deadlock event switching stage job routes through unified setStageSelection!
        this.setStageSelection({ jobId: deadlockedJob.jobId, galleryEntryId: null });
      }
      const offer = payload.recoveryOffer as DeadlockRecoveryOffer | undefined;
      if (offer) {
        this.recoveryOffers = [
          offer,
          ...this.recoveryOffers.filter((item) => item.jobId !== offer.jobId),
        ];
      }
      this.health = {
        ...this.health,
        backendState: 'ready_idle',
      };
      this.flashStatus('检测到静默死锁，已触发 8s 重启并禁止同 Seed 重排');
      this.emit();
      return;
    }

    if (envelope.type === 'lora_candidates') {
      const incoming = payload as Partial<LoraSearchResultPayload>;
      const candidates = Array.isArray(incoming.candidates) ? incoming.candidates : [];
      const fromAgent = incoming.origin === 'agent_tool';
      this.lora = {
        ...this.lora,
        ...(typeof incoming.query === 'string' ? { query: incoming.query } : {}),
        ...(typeof incoming.domesticOnly === 'boolean'
          ? { domesticOnly: incoming.domesticOnly }
          : {}),
        ...(incoming.proxyProbe ? { proxyProbe: incoming.proxyProbe } : {}),
        ...(Array.isArray(incoming.localMatches) ? { localMatches: incoming.localMatches } : {}),
        candidates,
        ...(Array.isArray(incoming.searchedSources)
          ? { searchedSources: incoming.searchedSources }
          : {}),
        ...(Array.isArray(incoming.sourceErrors) ? { sourceErrors: incoming.sourceErrors } : {}),
        searchedAt:
          typeof incoming.searchedAt === 'string'
            ? incoming.searchedAt
            : new Date().toISOString(),
        isSearching: false,
        lastErrorZh: null,
        unreadAgentPushCount:
          fromAgent && !this.lora.open
            ? Math.max(1, candidates.length)
            : this.lora.unreadAgentPushCount,
      };
      if (fromAgent) {
        this.flashStatus(
          candidates.length > 0
            ? `助手找到了 ${candidates.length} 个候选 LoRA，请核对封面后再下载。`
            : '助手已完成 LoRA 检索和网络代理检测。',
        );
      }
      this.emit();
      return;
    }

    if (
      envelope.type === 'lora_download_progress' &&
      typeof payload.candidateId === 'string'
    ) {
      const progress = payload as unknown as LoraDownloadProgressPayload;
      const mappedState =
        progress.status === 'completed'
          ? 'installed'
          : progress.status === 'failed'
            ? 'failed'
            : progress.status;
      this.lora = {
        ...this.lora,
        downloadsByCandidateId: {
          ...this.lora.downloadsByCandidateId,
          [progress.candidateId]: progress,
        },
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === progress.candidateId
            ? {
                ...c,
                downloadState: mappedState,
                ...(progress.relativeLoraPath ? { installedRelPath: progress.relativeLoraPath } : {}),
                ...(progress.mountedBlockId ? { installedBlockId: progress.mountedBlockId } : {}),
                ...(progress.errorZh ? { downloadErrorZh: progress.errorZh } : {}),
              }
            : c,
        ),
      };
      this.emit();
      return;
    }

    if (envelope.type === 'training_status') {
      const incomingSession =
        payload.session && typeof payload.session === 'object'
          ? (payload.session as TrainingSessionSnapshot)
          : null;
      if (!incomingSession) return;

      const isAgentDraft = incomingSession.origin === 'agent_tool';
      const isRunningOrFinished =
        incomingSession.status === 'uploading_dataset' ||
        incomingSession.status === 'training_running' ||
        incomingSession.status === 'cancelling' ||
        incomingSession.status === 'downloading_artifact' ||
        incomingSession.status === 'verifying_safetensors' ||
        incomingSession.status === 'completed';

      this.training = {
        ...this.training,
        session: incomingSession,
        activeTab:
          this.training.open && isRunningOrFinished ? 'progress' : this.training.activeTab,
        unreadAgentDraftCount:
          isAgentDraft && !this.training.open ? 1 : this.training.unreadAgentDraftCount,
        lastErrorZh: incomingSession.errorZh ?? (incomingSession.status === 'cancelled' || incomingSession.status === 'completed' ? null : this.training.lastErrorZh),
      };

      if (incomingSession.status === 'completed' && incomingSession.artifact) {
        this.flashStatus(
          `炼丹完成！${incomingSession.artifact.relativeLoraPath} 已校验落盘，可一键生成验收画布`,
        );
      } else if (isAgentDraft && !this.training.open) {
        this.flashStatus('助手已拟好训练方案。请手动筛选图集并确认，自动出图不会启动训练。');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'bootstrap_progress') {
      const incomingJob = payload as unknown as BootstrapJobSnapshot;
      if (!incomingJob || typeof incomingJob.jobId !== 'string') return;
      const isAgentPlan =
        incomingJob.origin === 'agent_tool' && incomingJob.status === 'awaiting_confirmation';
      const retainedToken =
        incomingJob.status === 'awaiting_confirmation' &&
        !incomingJob.ticket?.confirmationToken &&
        this.env.job?.jobId === incomingJob.jobId
          ? this.env.job.ticket?.confirmationToken
          : undefined;
      const mergedJob =
        retainedToken && incomingJob.ticket
          ? { ...incomingJob, ticket: { ...incomingJob.ticket, confirmationToken: retainedToken } }
          : incomingJob;

      this.env = {
        ...this.env,
        job: mergedJob,
        unreadAgentPlanCount:
          isAgentPlan && !this.env.open ? 1 : this.env.unreadAgentPlanCount,
        lastErrorZh: incomingJob.errorZh ?? null,
      };
      if (incomingJob.status === 'completed') {
        this.flashStatus('本地自适应部署/精选底座下载已完成！环境与模型库已就绪');
        void this.refreshEnvironmentInspection();
      } else if (isAgentPlan && !this.env.open) {
        this.flashStatus('助手已准备好安装和下载方案，请在「底座/部署」确认后启动。');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'custom_nodes_progress') {
      const incomingNodeJob = payload as unknown as CustomNodeJobSnapshot;
      if (!incomingNodeJob || typeof incomingNodeJob.jobId !== 'string') return;
      const isAgentNodePlan =
        incomingNodeJob.origin === 'agent_tool' &&
        incomingNodeJob.status === 'awaiting_confirmation';
      const retainedToken =
        incomingNodeJob.status === 'awaiting_confirmation' &&
        !incomingNodeJob.ticket?.confirmationToken &&
        this.env.customNodeJob?.jobId === incomingNodeJob.jobId
          ? this.env.customNodeJob.ticket?.confirmationToken
          : undefined;
      const mergedNodeJob =
        retainedToken && incomingNodeJob.ticket
          ? {
              ...incomingNodeJob,
              ticket: { ...incomingNodeJob.ticket, confirmationToken: retainedToken },
            }
          : incomingNodeJob;

      this.env = {
        ...this.env,
        customNodeJob: mergedNodeJob,
        activeTab: isAgentNodePlan && this.env.open ? 'nodes' : this.env.activeTab,
        unreadAgentPlanCount:
          isAgentNodePlan && !this.env.open ? 1 : this.env.unreadAgentPlanCount,
        lastErrorZh: incomingNodeJob.errorZh ?? null,
      };
      if (incomingNodeJob.status === 'completed') {
        void this.refreshEnvironmentInspection();
      } else if (isAgentNodePlan && !this.env.open) {
        this.flashStatus('助手已准备好安装方案，请在「扩展节点」页确认。');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'env_updated') {
      const rawObj = payload as Record<string, unknown>;
      const rep = (rawObj.report ?? payload) as EnvironmentDiagnosticReport;
      if (rep && typeof rep.checkedAt === 'string') {
        this.env = {
          ...this.env,
          report: rep,
          localModels: rep.installedModelFiles,
          ...(rep.installedCustomNodes ? { customNodes: rep.installedCustomNodes } : {}),
          ...(rep.activeTwinProfileId ? { twinActiveProfileId: rep.activeTwinProfileId } : {}),
          curatedPacks: hydrateCuratedModelPacks({
            gpu: rep.detectedGpu,
            installedFiles: rep.installedModelFiles,
            selectedPackIds: this.env.selectedPackIds,
          }),
        };
        this.lora = {
          ...this.lora,
          allLocalLoras: rep.installedModelFiles.loras,
        };
        this.emit();
      }
      return;
    }

    if (envelope.type === 'workflow_inspected') {
      const rawObj = payload as {
        readonly report?: WorkflowInspectionReport;
        readonly origin?: string;
      };
      if (rawObj?.report && typeof rawObj.report.inspectionId === 'string') {
        if (this.workflowDoctor.isInspecting || this.workflowDoctorApplying) return;
        this.invalidateWorkflowDoctorIntake();
        const fromAgent = rawObj.origin === 'agent_tool';
        this.workflowDoctor = {
          ...this.workflowDoctor,
          report: rawObj.report,
          isInspecting: false,
          lastErrorZh: null,
          unreadAgentReportCount:
            fromAgent && !this.workflowDoctor.open
              ? this.workflowDoctor.unreadAgentReportCount + 1
              : this.workflowDoctor.unreadAgentReportCount,
        };
        if (fromAgent && !this.workflowDoctor.open) {
          this.flashStatus('助手已检查外部工作流并处理风险项，点击「导入工作流」核对详情。');
        }
        this.emit();
      }
      return;
    }

    if(envelope.type==='storyboard_updated'){
      this.storyboard=payload as unknown as import('../../shared/types.js').StoryboardState;
      this.emit();return;
    }
    if (envelope.type === 'gallery_updated') {
      const rawObj = payload as {
        readonly entries?: readonly GalleryArtworkRecord[];
      };
      if (Array.isArray(rawObj?.entries)) {
        this.gallery = {
          ...this.gallery,
          entries: rawObj.entries,
        };
        this.emit();
      }
      return;
    }

    if (envelope.type === 'sweep_updated') {
      const rawObj = payload as {
        readonly sweep?: BatchSweepSnapshot | null;
        readonly origin?: 'ui' | 'agent_tool';
      };
      if ('sweep' in rawObj) {
        const incoming = rawObj.sweep ?? null;
        const isAgentDraft =
          incoming?.status === 'draft_awaiting_approval' &&
          (rawObj.origin === 'agent_tool' || incoming.origin === 'agent_tool');
        this.sweep = {
          ...this.sweep,
          activeSweep: incoming,
          unreadAgentDraftCount:
            isAgentDraft && !this.sweep.open
              ? this.sweep.unreadAgentDraftCount + 1
              : this.sweep.open
                ? 0
                : this.sweep.unreadAgentDraftCount,
        };
        if (isAgentDraft && !this.sweep.open && incoming) {
          this.flashStatus(
            `助手已规划「${incoming.titleZh}」（${incoming.totalCells} 格），待您打开工坊确认启动`,
          );
        }
        this.emit();
      }
      return;
    }

    if (envelope.type === 'settings_updated') {
      const rawObj = payload as { readonly settings?: ComfyScratchPublicSettings };
      if (rawObj?.settings && typeof rawObj.settings === 'object') {
        if (rawObj.settings.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(rawObj.settings.hostCapabilities);
        }
        this.hostSettings = {
          ...this.hostSettings,
          data: rawObj.settings,
          lastErrorZh: null,
        };
        this.emit();
      }
    }
  }

  connect(): () => void {
    this.activeConnections += 1;
    if (this.activeConnections === 1) {
      if (this.transport.openEventStream) {
        this.closeEventStream = this.transport.openEventStream(
          (envelope) => this.applyServerEnvelope(envelope),
          (status) => {
            this.sseStatus = status;
            this.emit();
          },
        );
      }
      if (this.transport.fetchLocalModels) {
        void this.transport
          .fetchLocalModels()
          .then((res) => {
            if (res.ok && res.catalog) {
              const cat = res.catalog;
              this.env = {
                ...this.env,
                localModels: {
                  checkpoints: cat.checkpoints ?? this.env.localModels.checkpoints,
                  unetModels: cat.unetModels ?? this.env.localModels.unetModels,
                  clipModels: cat.clipModels ?? this.env.localModels.clipModels,
                  vaeModels: cat.vaeModels ?? this.env.localModels.vaeModels,
                  loras: cat.loras ?? this.env.localModels.loras,
                  upscaleModels: cat.upscaleModels ?? this.env.localModels.upscaleModels,
                  controlnetModels:
                    cat.controlnetModels ?? this.env.localModels.controlnetModels ?? [],
                },
              };
              if (cat.loras && cat.loras.length > 0) {
                this.lora = { ...this.lora, allLocalLoras: cat.loras };
              }
              this.emit();
            }
          })
          .catch(() => {});
      }
      if(this.transport.studioAction) void this.studioAction('macros').catch(e=>this.notifyStatus(String(e)));
      if (this.transport.fetchPresets) {
        void this.transport
          .fetchPresets()
          .then((data) => {
            if (data.ok && Array.isArray(data.customPresets)) {
              this.customPresets = data.customPresets;
              this.emit();
            }
          })
          .catch(() => {});
      }
      if (this.transport.fetchGallery) {
        void this.transport
          .fetchGallery()
          .then((data) => {
            if (data.ok && Array.isArray(data.entries)) {
              this.gallery = {
                ...this.gallery,
                entries: data.entries,
              };
              this.emit();
            }
          })
          .catch(() => {});
      }
      if (this.transport.fetchWorkspace) {
        void this.transport
          .fetchWorkspace()
          .then((data) => {
            if (data?.workspace) {
              const rev =
                typeof data.workspaceRevision === 'number' && data.workspaceRevision > 0
                  ? data.workspaceRevision
                  : null;
              const fetchOutcome = this.reconcileIncomingAuthoritativeWorkspace(
                data.workspace,
                rev,
                'snapshot',
              );
              if (
                fetchOutcome === 'adopted' ||
                fetchOutcome === 'merged' ||
                fetchOutcome === 'conflict_draft'
              ) {
                this.emit();
              }
            }
          })
          .catch(() => {});
      }
    }

    return () => {
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      if (this.activeConnections === 0) {
        this.closeEventStream?.();
        this.closeEventStream = null;
      }
    };
  }

  dispose(): void {
    this.sketchListeners.clear();
    this.epClosed = true;
    this.workflowDoctorDisposed = true;
    this.invalidateWorkflowDoctorIntake();
    this.closeEventStream?.();
    this.closeEventStream = null;
    if (this.rejectTimer) clearTimeout(this.rejectTimer);
    if (this.undoToastTimer) clearTimeout(this.undoToastTimer);
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.listeners.clear();
  }
}

let sharedStudioStore: StudioStore | null = null;

export function getSharedStudioStore(): StudioStore {
  if (!sharedStudioStore) {
    sharedStudioStore = new StudioStore();
  }
  return sharedStudioStore;
}

export function resetSharedStudioStoreForTest(): void {
  sharedStudioStore?.dispose();
  sharedStudioStore = null;
}

export type { ModelArch };
