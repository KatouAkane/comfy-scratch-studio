import { mountInputImageIntoWorkspace } from '../../compiler/index.js';
import type { GallerySendToInputTarget, ScratchWorkspaceAst } from '../../shared/index.js';
import {
  encodeNonInterlacedRgbaPng,
  synthesizeNonDestructiveRgba,
  uint8ArrayToBase64,
} from '../inpaint/rgba-mask-synth.js';
import { buildFeatheredOverlayAlpha, featheredAreaRatio } from '../inpaint/mask-geometry.js';
import { updateBlockParam, setWorkspaceGateMode } from './workspace-ops.js';
import type {
  StageCompareAnchor,
  InpaintRefineIntent,
  InpaintRefineContext,
  InpaintRefineRequest,
} from './studio-types.js';
import { DEFAULT_INPAINT_MODAL_STATE } from './studio-defaults.js';
import { REFINE_INTENT_HINTS, applyInpaintRefineIntentHints } from './refine-hints.js';
import { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
import { EnvironmentStore } from './environment-store.js';

export class GalleryStore extends EnvironmentStore {
  /* ------------------------------------------------------------------------ */
  /* T015: Persistent Artwork Gallery, A/B Split Compare & RGBA Inpaint Modal */
  /* ------------------------------------------------------------------------ */

  openGalleryDrawer(): void {
    this.gallery = {
      ...this.gallery,
      open: true,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshGallery();
  }

  closeGalleryDrawer(): void {
    if (!this.gallery.open) return;
    this.gallery = {
      ...this.gallery,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
  }

  setGalleryFilter(patch: {
    readonly query?: string;
    readonly archFilter?: 'all' | 'krea2' | 'illustrious' | 'flux';
    readonly starredOnly?: boolean;
  }): void {
    this.gallery = {
      ...this.gallery,
      ...(patch.query !== undefined ? { query: patch.query } : {}),
      ...(patch.archFilter !== undefined ? { archFilter: patch.archFilter } : {}),
      ...(patch.starredOnly !== undefined ? { starredOnly: patch.starredOnly } : {}),
    };
    this.emit();
  }

  async refreshGallery(): Promise<void> {
    if (!this.transport.fetchGallery) return;
    this.gallery = { ...this.gallery, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.fetchGallery();
      if (res.ok && Array.isArray(res.entries)) {
        this.gallery = {
          ...this.gallery,
          isLoading: false,
          entries: res.entries,
          lastErrorZh: null,
        };
      } else {
        this.gallery = {
          ...this.gallery,
          isLoading: false,
          lastErrorZh: res.error ?? '读取作品画廊失败',
        };
      }
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '读取作品画廊异常',
      };
    }
    this.emit();
  }

  async toggleGalleryStar(entryId: string, starred: boolean): Promise<boolean> {
    if (!this.transport.starGalleryEntry) {
      this.gallery = {
        ...this.gallery,
        entries: this.gallery.entries.map((e) =>
          e.entryId === entryId ? { ...e, starred } : e,
        ),
      };
      this.emit();
      return true;
    }
    try {
      const res = await this.transport.starGalleryEntry({ entryId, starred });
      if (!res.ok) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '更新星标失败' };
        this.emit();
        return false;
      }
      if (Array.isArray(res.entries)) {
        this.gallery = { ...this.gallery, entries: res.entries, lastErrorZh: null };
      } else if (res.entry) {
        this.gallery = {
          ...this.gallery,
          entries: this.gallery.entries.map((e) => (e.entryId === entryId ? res.entry! : e)),
          lastErrorZh: null,
        };
      }
      this.flashStatus(starred ? '已星标收藏该作品（永久豁免自动淘汰）' : '已取消星标收藏');
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '更新星标异常',
      };
      this.emit();
      return false;
    }
  }

  async deleteGalleryEntry(entryId: string): Promise<boolean> {
    if (!this.transport.deleteGalleryEntry) {
      this.gallery = {
        ...this.gallery,
        entries: this.gallery.entries.filter((e) => e.entryId !== entryId),
      };
      if (this.selectedGalleryEntryId === entryId) {
        this.setStageSelection({ galleryEntryId: null });
      }
      if (this.stageCompare.pinnedAnchorA?.sourceId === entryId) {
        this.stageCompare = { ...this.stageCompare, pinnedAnchorA: null };
      }
      this.emit();
      return true;
    }
    try {
      const res = await this.transport.deleteGalleryEntry(entryId);
      if (!res.ok) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '删除画廊作品失败' };
        this.emit();
        return false;
      }
      if (Array.isArray(res.entries)) {
        this.gallery = { ...this.gallery, entries: res.entries, lastErrorZh: null };
      } else {
        this.gallery = {
          ...this.gallery,
          entries: this.gallery.entries.filter((e) => e.entryId !== entryId),
          lastErrorZh: null,
        };
      }
      if (this.selectedGalleryEntryId === entryId) {
        this.setStageSelection({ galleryEntryId: null });
      }
      if (this.stageCompare.pinnedAnchorA?.sourceId === entryId) {
        this.stageCompare = { ...this.stageCompare, pinnedAnchorA: null };
      }
      this.flashStatus('已删除画廊作品并清理无引用资产文件');
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '删除画廊作品异常',
      };
      this.emit();
      return false;
    }
  }

  async restoreGalleryEntry(entryId: string, lockSeed = true): Promise<boolean> {
    if (this.transport.restoreGalleryEntry) {
      try {
        const res = await this.transport.restoreGalleryEntry({ entryId, lockSeed });
        if (!res.ok || !res.workspace) {
          this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '恢复配方失败' };
          this.emit();
          return false;
        }
        const resRev =
          typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
            ? res.workspaceRevision
            : undefined;
        this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        this.lastSyncedUpdatedAt = res.workspace.updatedAt;
        this.commitWorkspace(
          res.workspace,
          lockSeed ? '从画廊恢复配方并锁定 Seed' : '从画廊恢复配方',
          { syncHost: false, markDirty: true },
        );
        this.syncedBaselineWorkspace = res.workspace;
        if (resRev !== undefined) {
          this.syncedBaselineRevision = resRev;
        }
        this.lastSyncedUserEditSeq = this.localUserEditSeq;
        this.pendingEditBaseRevision = null;
        this.flashStatus(
          lockSeed
            ? `已恢复配方并锁定 Seed #${res.entry?.seed ?? ''}（未自动出图）`
            : '已恢复原作品积木配方（未自动出图）',
        );
        return true;
      } catch (err) {
        this.gallery = {
          ...this.gallery,
          lastErrorZh: err instanceof Error ? err.message : '恢复配方异常',
        };
        this.emit();
        return false;
      }
    }
    const localEntry = this.gallery.entries.find((e) => e.entryId === entryId);
    if (!localEntry?.workspaceSnapshot) return false;
    this.commitWorkspace(localEntry.workspaceSnapshot, '从画廊恢复配方', { markDirty: true });
    return true;
  }

  async sendGalleryEntryToInput(
    entryId: string,
    target: GallerySendToInputTarget,
    imageIndex = 0,
  ): Promise<boolean> {
    if (!this.transport.sendGalleryToInput) return false;
    try {
      const res = await this.transport.sendGalleryToInput({
        entryId,
        target,
        imageIndex,
        workspace: this.workspace,
      });
      if (!res.ok || !res.workspace) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '送入画布积木失败' };
        this.emit();
        return false;
      }
      const sendInputRev = (res as { workspaceRevision?: number }).workspaceRevision;
      if (typeof sendInputRev === 'number' && sendInputRev > 0) {
        this.recordAuthoritativeHostSnapshot(res.workspace, sendInputRev);
      } else {
        this.recordHostRevision(sendInputRev);
      }
      this.lastSyncedUpdatedAt = res.workspace.updatedAt;
      this.commitWorkspace(res.workspace, `画廊作品送入 ${target}`, {
        syncHost: false,
        markDirty: true,
        ...(res.mountedBlockId ? { highlightBlockIds: [res.mountedBlockId] } : {}),
      });
      this.syncedBaselineWorkspace = res.workspace;
      if (typeof sendInputRev === 'number' && sendInputRev > 0) {
        this.syncedBaselineRevision = sendInputRev;
      }
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      this.pendingEditBaseRevision = null;
      if (res.mountedBlockId) {
        this.selectedBlockId = res.mountedBlockId;
      }
      const labelZh =
        target === 'img2img'
          ? '图生图参考底图'
          : target === 'controlnet'
            ? 'ControlNet 精准控图'
            : '局部重绘遮罩';
      this.flashStatus(`已将作品送入「${labelZh}」积木（自动解除互斥冲突，未自动出图）`);
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '送入参考图异常',
      };
      this.emit();
      return false;
    }
  }

  toggleBeforeAfterCompare(): void {
    this.stageCompare = {
      ...this.stageCompare,
      pinnedAnchorA: null,
      compareBeforeAfter: !this.stageCompare.compareBeforeAfter,
    };
    this.emit();
  }

  pinCompareAnchorA(anchor: StageCompareAnchor): void {
    this.stageCompare = {
      ...this.stageCompare,
      compareBeforeAfter: false,
      pinnedAnchorA: anchor,
    };
    this.flashStatus(`已钉选 ${anchor.labelZh} 为对比基准 A，点选另一张作品即可卷帘对比`);
    this.emit();
  }

  clearCompareAnchorA(): void {
    if (!this.stageCompare.pinnedAnchorA && !this.stageCompare.compareBeforeAfter) return;
    this.stageCompare = {
      ...this.stageCompare,
      pinnedAnchorA: null,
      compareBeforeAfter: false,
    };
    this.emit();
  }

  setCompareSplitPct(pct: number): void {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 50));
    if (this.stageCompare.splitPct === clamped) return;
    this.stageCompare = {
      ...this.stageCompare,
      splitPct: clamped,
    };
    this.emit();
  }

  openInpaintMaskModal(options?: {
    readonly targetBlockId?: string | null;
    readonly sourceImageUrl?: string | null;
    readonly sourceFilename?: string;
    readonly sourceEntryId?: string | null;
    readonly refineContext?: InpaintRefineContext | null;
  }): void {
    this.inpaintSessionSeq += 1;
    this.inpaintModal = {
      open: true,
      sessionId: this.inpaintSessionSeq,
      boundWorkspaceId: this.workspace.workspaceId,
      boundWorkspaceVersion: this.localWorkspaceVersion,
      boundStageSelectionVersion: this.stageSelectionVersion,
      targetBlockId: options?.targetBlockId ?? null,
      sourceImageUrl: options?.sourceImageUrl ?? null,
      sourceFilename: options?.sourceFilename?.trim() || 'inpaint_mask.png',
      sourceEntryId: options?.sourceEntryId ?? null,
      refineContext: options?.refineContext ?? null,
    };
    this.emit();
  }

  /**
   * v0.2.3 Wave 2B + W3-04/W3-12: one-click 「局部精修」 from an N-draw / X-Y grid cell,
   * a gallery artwork or the stage. Restores that image's exact recipe (locked seed) when
   * known, confirms 「先审积木再跑」 with Host BEFORE opening the modal, and reports honestly
   * when falling back to the current canvas recipe & seed.
   */
  async sendImageToInpaintRefine(request: InpaintRefineRequest): Promise<boolean> {
    this.activeRefineRequestCount += 1;
    let ok = false;
    try {
      ok = await this.executeSendImageToInpaintRefine(request);
      return ok;
    } finally {
      this.activeRefineRequestCount = Math.max(0, this.activeRefineRequestCount - 1);
      // W3R-09 / W3R6-06: If refine exited with failure (e.g., gate rejected or threw) after cancelling our
      // debounced save, restore conditional saving for any remaining unconfirmed local edits immediately when
      // idle, OR arm deferred recovery so the moment an earlier in-flight PUT finishes, newer edits are saved!
      if (
        !ok &&
        this.activeRefineRequestCount === 0 &&
        this.conflictDraft === null &&
        this.syncTimer === null &&
        this.hasUncommittedLocalWorkspaceEdits()
      ) {
        if (this.pendingWorkspaceSyncCount > 0) {
          this.pendingRecoveryAfterInflightSync = true;
        } else if (this.transport.putWorkspace) {
          this.pendingRecoveryAfterInflightSync = false;
          this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: true });
        } else {
          this.pendingRecoveryAfterInflightSync = false;
          this.saveRefineFailureRecoveryDraft();
        }
      }
    }
  }

  protected async executeSendImageToInpaintRefine(request: InpaintRefineRequest): Promise<boolean> {
    // W3R-09: Capture request generation, user edit sequence, and edit baseline BEFORE the VERY FIRST async op
    // (including archived recipe restore with `galleryEntryId` and sweep cell restore)!
    const reqSeq = ++this.refineRequestSeq;
    const entryUserEditSeq = this.localUserEditSeq;
    const entryWorkspace = this.workspace;
    const entryBaselineAst = this.syncedBaselineWorkspace;
    const hadPendingLocalSyncAtEntry =
      this.syncTimer !== null || this.pendingWorkspaceSyncCount > 0;
    const userEditedCanvasSinceStageSelect =
      this.lastUserCanvasEditVersion > this.lastStageSelectionEditVersion;
    // Cancel any queued debounced workspace PUT so an older `auto_run` snapshot cannot race ahead
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }

    let imageUrl: string | undefined;
    let filename = 'refine.png';
    let labelZh = '';
    let sourceSeed: number | null = null;
    let sourceEntryId: string | null = null;
    let recipeRestored = false;
    let editedDuringRestore = false;

    const restoreGalleryEntryPreservingConcurrentEdits = async (entryId: string): Promise<boolean> => {
      if (this.transport.restoreGalleryEntry) {
        try {
          const res = await this.transport.restoreGalleryEntry({ entryId, lockSeed: true });
          if (reqSeq !== this.refineRequestSeq) return false;
          if (!res.ok || !res.workspace) {
            this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '恢复配方失败' };
            this.emit();
            return false;
          }
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : undefined;
          this.recordAuthoritativeHostSnapshot(res.workspace, resRev);

          if (this.localUserEditSeq !== entryUserEditSeq) {
            // W3R-09: User typed/edited while slow gallery restore was in flight!
            // Do NOT clobber `this.workspace` with the archived recipe — keep user's edit for 3-way reconciliation!
            editedDuringRestore = true;
            if (this.syncTimer) {
              clearTimeout(this.syncTimer);
              this.syncTimer = null;
            }
            return true;
          }

          // No concurrent user edits during restore -> adopt latest paired Host snapshot cleanly (with undo entry)
          // without bumping `localUserEditSeq`!
          const adoptedRestorePair =
            this.latestAuthoritativeHostSnapshot &&
            resRev !== undefined &&
            this.latestAuthoritativeHostSnapshot.revision > resRev
              ? this.latestAuthoritativeHostSnapshot
              : { workspace: res.workspace, revision: resRev };
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: '从画廊恢复配方并锁定 Seed',
              timestamp: this.now(),
            },
          ];
          this.future = [];
          this.adoptAuthoritativeWorkspace(adoptedRestorePair.workspace, {
            workspaceRevision: adoptedRestorePair.revision,
          });
          this.dirtyFromPreset = true;
          this.emit();
          return true;
        } catch (err) {
          if (reqSeq !== this.refineRequestSeq) return false;
          this.gallery = {
            ...this.gallery,
            lastErrorZh: err instanceof Error ? err.message : '恢复配方异常',
          };
          this.emit();
          return false;
        }
      }
      const localEntry = this.gallery.entries.find((e) => e.entryId === entryId);
      if (!localEntry?.workspaceSnapshot) return false;
      this.past = [
        ...this.past.slice(-(this.maxUndo - 1)),
        {
          workspace: this.workspace,
          labelZh: '从画廊恢复配方',
          timestamp: this.now(),
        },
      ];
      this.future = [];
      this.adoptAuthoritativeWorkspace(localEntry.workspaceSnapshot, { markSynced: false });
      this.dirtyFromPreset = true;
      this.emit();
      return true;
    };

    const applySweepCellPreservingConcurrentEdits = async (
      cellIndex: number,
      sweepId?: string,
    ): Promise<boolean> => {
      if (!this.transport.applySweepCell) {
        this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持采纳单元格参数' };
        this.emit();
        return false;
      }
      try {
        const res = await this.transport.applySweepCell({
          cellIndex,
          ...(sweepId
            ? { sweepId }
            : this.sweep.activeSweep?.sweepId
              ? { sweepId: this.sweep.activeSweep.sweepId }
              : {}),
        });
        if (reqSeq !== this.refineRequestSeq) return false;
        if (!res.ok || !res.workspace) {
          this.sweep = { ...this.sweep, lastErrorZh: res.error ?? '采纳该格参数失败' };
          this.emit();
          return false;
        }
        const resRev =
          typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
            ? res.workspaceRevision
            : undefined;
        this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        this.sweep = { ...this.sweep, open: false, lastErrorZh: null };

        if (this.localUserEditSeq !== entryUserEditSeq) {
          editedDuringRestore = true;
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          this.emit();
          return true;
        }

        const adoptedSweepPair =
          this.latestAuthoritativeHostSnapshot &&
          resRev !== undefined &&
          this.latestAuthoritativeHostSnapshot.revision > resRev
            ? this.latestAuthoritativeHostSnapshot
            : { workspace: res.workspace, revision: resRev };
        this.past = [
          ...this.past.slice(-(this.maxUndo - 1)),
          {
            workspace: this.workspace,
            labelZh: `采纳批次第 ${cellIndex + 1} 格参数`,
            timestamp: this.now(),
          },
        ];
        this.future = [];
        this.adoptAuthoritativeWorkspace(adoptedSweepPair.workspace, {
          workspaceRevision: adoptedSweepPair.revision,
        });
        this.dirtyFromPreset = true;
        this.emit();
        return true;
      } catch (err) {
        if (reqSeq !== this.refineRequestSeq) return false;
        this.sweep = {
          ...this.sweep,
          lastErrorZh: err instanceof Error ? err.message : '采纳单元格参数异常',
        };
        this.emit();
        return false;
      }
    };

    if (request.origin === 'sweep_cell') {
      const { cell } = request;
      if (!cell.outputImageUrl) {
        this.sweep = { ...this.sweep, lastErrorZh: '这一格还没有成图，等它画完再来精修吧' };
        this.emit();
        return false;
      }
      const sweep = this.sweep.activeSweep;
      recipeRestored = await applySweepCellPreservingConcurrentEdits(
        cell.cellIndex,
        request.sweepId ?? sweep?.sweepId,
      );
      if (reqSeq !== this.refineRequestSeq || !recipeRestored) return false;
      imageUrl = cell.outputImageUrl;
      sourceSeed = cell.seed;
      sourceEntryId = cell.galleryEntryId ?? null;
      filename = `sweep_cell${cell.cellIndex + 1}_seed_${cell.seed}.png`;
      const scope = sweep?.mode === 'xy_grid' ? 'X/Y 网格' : `${sweep?.totalCells ?? ''} 连抽`.trim();
      const cellLabel = cell.yLabel ? `${cell.xLabel} · ${cell.yLabel}` : cell.xLabel;
      labelZh = `${scope}第 ${cell.cellIndex + 1} 张 · ${cellLabel}`;
    } else if (request.origin === 'gallery') {
      const entry = this.gallery.entries.find((e) => e.entryId === request.entryId);
      imageUrl = entry?.imageUrls[request.imageIndex ?? 0] ?? entry?.imageUrls[0];
      if (!entry || !imageUrl) {
        this.gallery = { ...this.gallery, lastErrorZh: '找不到这张作品的原图，可能已被删除' };
        this.emit();
        return false;
      }
      this.closeGalleryDrawer();
      recipeRestored = await restoreGalleryEntryPreservingConcurrentEdits(entry.entryId);
      if (reqSeq !== this.refineRequestSeq) return false;
      sourceSeed = entry.seed;
      sourceEntryId = entry.entryId;
      filename = `${entry.entryId}.png`;
      labelZh = `画廊作品 #${entry.seed}`;
    } else {
      imageUrl = request.imageUrl;
      filename = request.filename;
      sourceSeed = request.seed ?? null;
      sourceEntryId = request.galleryEntryId ?? null;
      // W3R-09: When refining directly from the Stage right after editing the canvas prompt/blocks,
      // preserve the user's fresh edits instead of overwriting them with the archived gallery recipe!
      const preserveFreshStageEdits =
        hadPendingLocalSyncAtEntry || userEditedCanvasSinceStageSelect;
      if (sourceEntryId && !preserveFreshStageEdits) {
        recipeRestored = await restoreGalleryEntryPreservingConcurrentEdits(sourceEntryId);
        if (reqSeq !== this.refineRequestSeq) return false;
      }
      labelZh = sourceSeed !== null ? `舞台成图 #${sourceSeed}` : '舞台成图';
    }

    // W3-04 / W3R-02 / W3R-09: ALWAYS obtain authoritative Host review_first confirmation before
    // entering refine, reconcile workspaceConflict / historical gate responses / in-flight local edits
    // against the latest paired (AST, revision) review_first Host canvas, and preserve recoverable drafts if unmergeable!
    const gateForcedReview =
      entryWorkspace.gateMode === 'auto_run' || this.workspace.gateMode === 'auto_run';
    const hadPendingLocalSync =
      hadPendingLocalSyncAtEntry || this.syncTimer !== null || this.pendingWorkspaceSyncCount > 0;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const preRequestUserEditSeq = editedDuringRestore ? entryUserEditSeq : this.localUserEditSeq;
    const preRequestBaselineAst = editedDuringRestore ? entryWorkspace : entryBaselineAst;
    const localGatedSnapshot = setWorkspaceGateMode(this.workspace, 'review_first');
    const shouldCarryLocalEdits =
      !recipeRestored &&
      (hadPendingLocalSync || this.dirtyFromPreset || userEditedCanvasSinceStageSelect);

    const reconcileDraftOntoReviewHost = async (
      initialHostAst: ScratchWorkspaceAst,
      initialHostRev: number,
      initialBaselineAst: ScratchWorkspaceAst,
      initialDraftAst: ScratchWorkspaceAst,
    ): Promise<boolean> => {
      let hostAst = initialHostAst;
      let hostRev = initialHostRev;
      let baselineAst = initialBaselineAst;
      let draftAst = setWorkspaceGateMode(initialDraftAst, 'review_first');

      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (reqSeq !== this.refineRequestSeq) return false;
        // Guarantee Host is locked at review_first before committing any reconciled draft!
        if (hostAst.gateMode !== 'review_first') {
          if (!this.transport.setWorkspaceGateMode) {
            this.preserveConflictDraft({
              draftWorkspace: draftAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: hostAst,
              hostRevision: hostRev,
              conflictingFields: ['workspace.gateMode'],
              reasonZh: '后端未能维持「先审积木再跑」门禁，已保留您的草稿并取消进入精修',
            });
            this.emit();
            return false;
          }
          const lockRes = await this.transport.setWorkspaceGateMode({
            gateMode: 'review_first',
            reason: 'inpaint_refine',
          });
          if (reqSeq !== this.refineRequestSeq) return false;
          const lockResRev =
            typeof lockRes.workspaceRevision === 'number' && lockRes.workspaceRevision > 0
              ? lockRes.workspaceRevision
              : 0;
          const lockedOk =
            lockRes.ok === true &&
            (lockRes.gateMode === undefined || lockRes.gateMode === 'review_first') &&
            (lockRes.workspace === undefined || lockRes.workspace.gateMode === 'review_first');
          if (!lockedOk || !lockRes.workspace) {
            this.preserveConflictDraft({
              draftWorkspace: draftAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: hostAst,
              hostRevision: hostRev,
              conflictingFields: ['workspace.gateMode'],
              reasonZh: lockRes.error ?? '后端未能确认「先审积木再跑」安全门禁，已保留草稿并取消进入精修',
            });
            this.emit();
            return false;
          }
          if (lockResRev > 0) {
            this.recordAuthoritativeHostSnapshot(lockRes.workspace, lockResRev);
          }
          // W3R-09: NEVER mix `lockRes.workspace` with a larger unrelated revision!
          if (
            this.latestAuthoritativeHostSnapshot &&
            lockResRev > 0 &&
            this.latestAuthoritativeHostSnapshot.revision > lockResRev
          ) {
            hostAst = this.latestAuthoritativeHostSnapshot.workspace;
            hostRev = this.latestAuthoritativeHostSnapshot.revision;
          } else {
            hostAst = lockRes.workspace;
            hostRev = lockResRev > 0 ? lockResRev : hostRev;
          }
        }

        const merge = reconcileWorkspaceEditsFromBaseline(baselineAst, draftAst, hostAst, {
          forceHostReviewFirst: true,
        });
        if (!merge.ok || !merge.mergedWorkspace) {
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: hostAst,
            hostRevision: hostRev,
            conflictingFields: merge.conflictingFields,
            reasonZh: `精修前检测到画布同字段冲突（${merge.conflictingFields.join(', ')}），已锁定先审模式并保留您的本地草稿（可一键恢复）`,
          });
          this.emit();
          return false;
        }

        const mergedToPut = setWorkspaceGateMode(merge.mergedWorkspace, 'review_first');
        if (!this.transport.putWorkspace) {
          this.adoptAuthoritativeWorkspace(mergedToPut, { workspaceRevision: hostRev });
          return true;
        }

        const userEditSeqBeforePut = this.localUserEditSeq;
        const putRes = await this.transport.putWorkspace(
          mergedToPut,
          hostRev > 0 ? { baseRevision: hostRev } : undefined,
        );
        if (reqSeq !== this.refineRequestSeq) return false;

        const putResRev =
          putRes &&
          typeof putRes === 'object' &&
          typeof putRes.workspaceRevision === 'number' &&
          putRes.workspaceRevision > 0
            ? putRes.workspaceRevision
            : 0;
        if (putRes && typeof putRes === 'object' && putRes.workspace && putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(putRes.workspace, putResRev);
        }

        if (putRes && typeof putRes === 'object' && putRes.ok === false && putRes.status === 409) {
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision >= putResRev
              ? this.latestAuthoritativeHostSnapshot
              : putRes.workspace && putResRev > 0
                ? { workspace: putRes.workspace, revision: putResRev }
                : null;
          if (latestPair && attempt < 1) {
            baselineAst = hostAst;
            hostAst = latestPair.workspace;
            hostRev = latestPair.revision;
            draftAst = setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : mergedToPut,
              'review_first',
            );
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: latestPair?.workspace ?? putRes.workspace ?? hostAst,
            hostRevision: latestPair?.revision ?? (putResRev > 0 ? putResRev : hostRev),
            conflictingFields: ['workspace.concurrent_conflict'],
            reasonZh:
              putRes.error ?? '精修前画布连续冲突，已锁定先审模式并完整保留您的本地草稿',
          });
          this.emit();
          return false;
        }

        const putOk =
          putRes === undefined ||
          (putRes.ok !== false &&
            (putRes.workspace === undefined || putRes.workspace.gateMode === 'review_first'));
        if (!putOk) {
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: hostAst,
            hostRevision: hostRev,
            conflictingFields: ['workspace.sync_failed'],
            reasonZh:
              (putRes && typeof putRes === 'object' ? putRes.error : undefined) ??
              '精修前同步编辑至先审画布失败，已保留本地草稿',
          });
          this.emit();
          return false;
        }

        const committedRev = putResRev > 0 ? putResRev : hostRev;
        const committedAst =
          putRes && typeof putRes === 'object' && putRes.workspace ? putRes.workspace : mergedToPut;
        if (putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(committedAst, putResRev);
        }

        // If a newer Host SSE arrived while our reconciled PUT was in flight, re-reconcile against that newer paired snapshot!
        const newerAfterPut =
          this.latestAuthoritativeHostSnapshot &&
          putResRev > 0 &&
          this.latestAuthoritativeHostSnapshot.revision > putResRev
            ? this.latestAuthoritativeHostSnapshot
            : null;
        if (newerAfterPut) {
          if (attempt < 1) {
            baselineAst = committedAst;
            hostAst = newerAfterPut.workspace;
            hostRev = newerAfterPut.revision;
            draftAst = setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : committedAst,
              'review_first',
            );
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : committedAst,
              'review_first',
            ),
            baselineWorkspace: committedAst,
            hostWorkspace: newerAfterPut.workspace,
            hostRevision: newerAfterPut.revision,
            conflictingFields: ['workspace.concurrent_conflict'],
            reasonZh: '精修提交期间后端再次更新，已保留本地草稿并取消进入精修',
          });
          this.emit();
          return false;
        }

        // If user genuinely edited AGAIN while our reconciled PUT was in flight (excluding our own Host SSE echoes!),
        // capture those fresh edits and reconcile once more!
        if (this.localUserEditSeq !== userEditSeqBeforePut) {
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          if (attempt < 1) {
            baselineAst = hostAst;
            hostAst = committedAst;
            hostRev = committedRev;
            draftAst = setWorkspaceGateMode(this.workspace, 'review_first');
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: setWorkspaceGateMode(this.workspace, 'review_first'),
            baselineWorkspace: committedAst,
            hostWorkspace: committedAst,
            hostRevision: committedRev,
            conflictingFields: ['workspace.inflight_edit'],
            reasonZh: '精修请求期间检测到持续新编辑，已保留草稿，请稍候重试进入精修',
          });
          this.emit();
          return false;
        }

        this.adoptAuthoritativeWorkspace(committedAst, { workspaceRevision: committedRev });
        this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits || editedDuringRestore;
        return true;
      }
      return false;
    };

    if (this.transport.setWorkspaceGateMode) {
      try {
        const baseRevision =
          this.pendingEditBaseRevision ??
          (this.syncedBaselineRevision > 0
            ? this.syncedBaselineRevision
            : this.hostWorkspaceRevision > 0
              ? this.hostWorkspaceRevision
              : undefined);
        const gateRes = await this.transport.setWorkspaceGateMode({
          gateMode: 'review_first',
          reason: 'inpaint_refine',
          ...(shouldCarryLocalEdits && !editedDuringRestore
            ? {
                workspace: localGatedSnapshot,
                ...(baseRevision !== undefined ? { baseRevision } : {}),
              }
            : {}),
        });
        if (reqSeq !== this.refineRequestSeq) return false;

        const hostConfirmedReview =
          gateRes.ok === true &&
          (gateRes.gateMode === undefined || gateRes.gateMode === 'review_first') &&
          (gateRes.workspace === undefined || gateRes.workspace.gateMode === 'review_first');
        if (!hostConfirmedReview) {
          this.flashStatus(
            gateRes.error ?? '后端未能确认「先审积木再跑」安全门禁，已取消进入精修以防静默出图',
          );
          this.emit();
          return false;
        }

        const respRev =
          typeof gateRes.workspaceRevision === 'number' && gateRes.workspaceRevision > 0
            ? gateRes.workspaceRevision
            : undefined;
        const isHistoricalGateResp =
          respRev !== undefined &&
          this.hostWorkspaceRevision > 0 &&
          respRev < this.hostWorkspaceRevision;
        if (gateRes.workspace && respRev !== undefined) {
          this.recordAuthoritativeHostSnapshot(gateRes.workspace, respRev);
        }

        const editedDuringGateRequest = this.localUserEditSeq !== preRequestUserEditSeq;
        const hasWorkspaceConflict = gateRes.workspaceConflict === true;

        if (isHistoricalGateResp || hasWorkspaceConflict || editedDuringGateRequest || editedDuringRestore) {
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          // W3R-09: ALWAYS use an AST and revision from the EXACT SAME authoritative response/snapshot!
          let latestHostAst: ScratchWorkspaceAst;
          let latestHostRev: number;
          if (isHistoricalGateResp) {
            const fetched = this.transport.fetchWorkspace
              ? await this.transport.fetchWorkspace().catch(() => null)
              : null;
            if (reqSeq !== this.refineRequestSeq) return false;

            const fetchedRev =
              fetched &&
              typeof fetched.workspaceRevision === 'number' &&
              Number.isFinite(fetched.workspaceRevision) &&
              fetched.workspaceRevision > 0
                ? fetched.workspaceRevision
                : 0;
            const fetchedOk =
              fetched !== null &&
              (!('ok' in fetched) || (fetched as { readonly ok?: boolean }).ok !== false);
            const fetchedValid = Boolean(fetchedOk && fetched?.workspace && fetchedRev > 0);
            if (!fetchedValid || !fetched?.workspace) {
              // W3R-09: Fetching latest canvas FAILED (or lacked a valid versioned snapshot):
              // NEVER pair old `syncedBaselineWorkspace` with a newer `hostWorkspaceRevision`!
              // Preserve local draft and STOP opening the inpaint refine modal!
              const draftToSave = setWorkspaceGateMode(
                this.localUserEditSeq !== preRequestUserEditSeq ? this.workspace : localGatedSnapshot,
                'review_first',
              );
              const fallbackPair = this.latestAuthoritativeHostSnapshot;
              if (fallbackPair) {
                this.preserveConflictDraft({
                  draftWorkspace: draftToSave,
                  baselineWorkspace: preRequestBaselineAst,
                  hostWorkspace: fallbackPair.workspace,
                  hostRevision: fallbackPair.revision,
                  conflictingFields: ['workspace.fetch_latest_failed'],
                  reasonZh: '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                });
              } else {
                this.conflictDraft = {
                  draftWorkspace: draftToSave,
                  baselineWorkspace: preRequestBaselineAst,
                  hostWorkspace: this.syncedBaselineWorkspace,
                  hostRevision: this.syncedBaselineRevision,
                  conflictingFields: ['workspace.fetch_latest_failed'],
                  reasonZh: '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                  createdAt: new Date(this.now()).toISOString(),
                };
                this.flashStatus(
                  '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                );
              }
              this.emit();
              return false;
            }

            // Record the fetched atomic pair `(fetched.workspace, fetchedRev)`!
            this.recordAuthoritativeHostSnapshot(fetched.workspace, fetchedRev);

            // If another Host update arrived via SSE DURING the slow GET, adopt BOTH the AST AND revision
            // from `latestAuthoritativeHostSnapshot` (never mixing `fetched.workspace` with a larger revision!).
            if (
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > fetchedRev
            ) {
              latestHostAst = this.latestAuthoritativeHostSnapshot.workspace;
              latestHostRev = this.latestAuthoritativeHostSnapshot.revision;
            } else {
              latestHostAst = fetched.workspace;
              latestHostRev = fetchedRev;
            }
          } else if (
            this.latestAuthoritativeHostSnapshot &&
            (respRev === undefined || this.latestAuthoritativeHostSnapshot.revision > respRev)
          ) {
            latestHostAst = this.latestAuthoritativeHostSnapshot.workspace;
            latestHostRev = this.latestAuthoritativeHostSnapshot.revision;
          } else if (gateRes.workspace && respRev !== undefined) {
            latestHostAst = gateRes.workspace;
            latestHostRev = respRev;
          } else {
            latestHostAst = gateRes.workspace ?? this.syncedBaselineWorkspace;
            latestHostRev = respRev ?? this.syncedBaselineRevision;
          }

          // Sample user's latest draft AFTER any slow GET so edits during slow GET are also preserved!
          const editedSincePreRequest = this.localUserEditSeq !== preRequestUserEditSeq;
          const latestLocalDraft = editedSincePreRequest ? this.workspace : localGatedSnapshot;
          // If Host accepted our pre-request snapshot (no conflict, not historical, not editedDuringRestore)
          // and the user edited further while `setWorkspaceGateMode` was in flight, diff those fresh edits from
          // `localGatedSnapshot` (what Host just committed) rather than the pre-request baseline!
          const mergeBaselineAst =
            !hasWorkspaceConflict &&
            !isHistoricalGateResp &&
            !editedDuringRestore &&
            editedSincePreRequest &&
            shouldCarryLocalEdits
              ? localGatedSnapshot
              : preRequestBaselineAst;
          const reconciledOk = await reconcileDraftOntoReviewHost(
            latestHostAst,
            latestHostRev,
            mergeBaselineAst,
            latestLocalDraft,
          );
          if (!reconciledOk) {
            return false;
          }
        } else {
          const confirmedAst = gateRes.workspace ?? localGatedSnapshot;
          this.adoptAuthoritativeWorkspace(confirmedAst, {
            workspaceRevision: respRev,
          });
          this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits;
        }
      } catch {
        this.flashStatus('切换「先审积木再跑」门禁请求失败，已取消进入精修以防静默出图');
        this.emit();
        return false;
      }
    } else if (this.transport.putWorkspace && (gateForcedReview || hadPendingLocalSync || editedDuringRestore)) {
      try {
        const baseRevision =
          this.pendingEditBaseRevision ??
          (this.syncedBaselineRevision > 0
            ? this.syncedBaselineRevision
            : this.hostWorkspaceRevision > 0
              ? this.hostWorkspaceRevision
              : undefined);
        const putRes = await this.transport.putWorkspace(
          localGatedSnapshot,
          baseRevision !== undefined ? { baseRevision } : undefined,
        );
        if (reqSeq !== this.refineRequestSeq) return false;
        const putResRev =
          putRes && typeof putRes === 'object' && typeof putRes.workspaceRevision === 'number' && putRes.workspaceRevision > 0
            ? putRes.workspaceRevision
            : 0;
        if (putRes && typeof putRes === 'object' && putRes.workspace && putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(putRes.workspace, putResRev);
        }
        if (putRes && typeof putRes === 'object' && putRes.ok === false && putRes.status === 409 && putRes.workspace) {
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision > putResRev
              ? this.latestAuthoritativeHostSnapshot
              : { workspace: putRes.workspace, revision: putResRev || this.syncedBaselineRevision };
          const reconciledOk = await reconcileDraftOntoReviewHost(
            latestPair.workspace,
            latestPair.revision,
            preRequestBaselineAst,
            this.localUserEditSeq !== preRequestUserEditSeq ? this.workspace : localGatedSnapshot,
          );
          if (!reconciledOk) return false;
        } else {
          const putConfirmed =
            putRes === undefined ||
            (putRes.ok !== false &&
              (putRes.workspace === undefined || putRes.workspace.gateMode === 'review_first'));
          if (!putConfirmed) {
            this.flashStatus(
              (putRes && typeof putRes === 'object' ? putRes.error : undefined) ??
                '同步「先审积木再跑」门禁到后端失败，已取消进入精修',
            );
            this.emit();
            return false;
          }
          const committedRev = putResRev > 0 ? putResRev : undefined;
          const confirmedAst =
            putRes && typeof putRes === 'object' && putRes.workspace
              ? putRes.workspace
              : localGatedSnapshot;
          if (this.localUserEditSeq !== preRequestUserEditSeq) {
            const reconciledOk = await reconcileDraftOntoReviewHost(
              confirmedAst,
              committedRev ?? this.syncedBaselineRevision,
              localGatedSnapshot,
              this.workspace,
            );
            if (!reconciledOk) return false;
          } else {
            this.adoptAuthoritativeWorkspace(confirmedAst, { workspaceRevision: committedRev });
            this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits || editedDuringRestore;
          }
        }
      } catch {
        this.flashStatus('同步「先审积木再跑」门禁到后端失败，已取消进入精修');
        this.emit();
        return false;
      }
    } else if (gateForcedReview) {
      this.setGateMode('review_first');
    }

    if (reqSeq !== this.refineRequestSeq) return false;

    // W3-12: Only report seed as locked when the source recipe was actually restored onto the canvas!
    const lockedSeed = recipeRestored ? sourceSeed : null;

    this.openInpaintMaskModal({
      sourceImageUrl: imageUrl,
      sourceFilename: filename,
      sourceEntryId,
      refineContext: {
        origin: request.origin,
        labelZh,
        seed: lockedSeed,
        recipeRestored,
        gateForcedReview,
      },
    });
    this.flashStatus(
      recipeRestored
        ? `已载入成图与原配方${lockedSeed !== null ? `（Seed #${lockedSeed} 已锁定）` : ''}，涂抹要修的地方后点「应用」· 不会自动出图`
        : '已载入成图（沿用当前画布配方与种子），涂抹要修的地方后点「应用」· 不会自动出图',
    );
    this.emit();
    return true;
  }

  /**
   * W3R-08: Authoritative synchronous check against live store state (never render-lagged refs)
   * confirming whether an in-flight mask encode or upload still belongs to the active session,
   * workspace version, and stage selection version.
   */
  isInpaintCommitContextCurrent(ctx: {
    readonly wasModalOpen: boolean;
    readonly sessionId: number;
    readonly workspaceId: string;
    readonly workspaceVersion: number;
    readonly stageSelectionVersion: number;
  }): boolean {
    if (ctx.wasModalOpen && !this.inpaintModal.open) return false;
    if (this.inpaintModal.sessionId !== ctx.sessionId) return false;
    if (this.workspace.workspaceId !== ctx.workspaceId) return false;
    if (this.localWorkspaceVersion !== ctx.workspaceVersion) return false;
    if (this.stageSelectionVersion !== ctx.stageSelectionVersion) return false;
    return true;
  }

  /**
   * W3R-08: End-to-end mask encode + upload pipeline that re-checks session, workspace version,
   * and stage selection version BOTH immediately after PNG encoding (preventing stale uploads)
   * AND immediately after upload completion (preventing stale mounting).
   */
  async encodeAndCommitInpaintMask(params: {
    readonly filename: string;
    readonly sourceRgba: Uint8ClampedArray;
    readonly maskBitmap: Uint8Array;
    readonly width: number;
    readonly height: number;
    readonly clientMaskAreaRatio: number;
    readonly featherPx?: number;
    readonly refineIntent?: InpaintRefineIntent;
    readonly sessionId?: number;
    readonly encodePng?: (
      rgba: Uint8ClampedArray,
      width: number,
      height: number,
    ) => Promise<Uint8Array>;
  }): Promise<boolean> {
    const capturedModal = this.inpaintModal;
    const wasModalOpen = capturedModal.open;
    if (params.sessionId !== undefined && (!wasModalOpen || params.sessionId !== capturedModal.sessionId)) {
      return false;
    }
    const ctx = {
      wasModalOpen,
      sessionId: capturedModal.sessionId,
      workspaceId: wasModalOpen
        ? (capturedModal.boundWorkspaceId ?? this.workspace.workspaceId)
        : this.workspace.workspaceId,
      workspaceVersion: wasModalOpen ? capturedModal.boundWorkspaceVersion : this.localWorkspaceVersion,
      stageSelectionVersion: wasModalOpen
        ? capturedModal.boundStageSelectionVersion
        : this.stageSelectionVersion,
    };

    const mergedRgba = synthesizeNonDestructiveRgba(params.sourceRgba, params.maskBitmap);
    const alpha = params.featherPx ? buildFeatheredOverlayAlpha(params.maskBitmap,params.width,params.height,params.featherPx) : null;
    if (alpha) for (let i=0;i<alpha.length;i++) mergedRgba[4*i+3]=255-alpha[i]!;
    const encodeFn = params.encodePng ?? encodeNonInterlacedRgbaPng;
    const pngBytes = await encodeFn(mergedRgba, params.width, params.height);

    // W3R-08: Discard immediately if ANY single workspace replacement or stage selection change occurred during encoding!
    if (!this.isInpaintCommitContextCurrent(ctx)) {
      return false;
    }

    const dataBase64 = uint8ArrayToBase64(pngBytes);
    return await this.commitInpaintMaskPng({
      filename: params.filename,
      dataBase64,
      clientMaskAreaRatio: alpha ? featheredAreaRatio(alpha) : params.clientMaskAreaRatio,
      featherPx: params.featherPx,
      ...(params.refineIntent ? { refineIntent: params.refineIntent } : {}),
      sessionId: ctx.sessionId,
    });
  }

  closeInpaintMaskModal(): void {
    if (!this.inpaintModal.open) return;
    // W3-05: Invalidate active sessionId so any in-flight encode/upload commit is discarded!
    this.inpaintSessionSeq += 1;
    this.inpaintModal = {
      ...DEFAULT_INPAINT_MODAL_STATE,
      sessionId: this.inpaintSessionSeq,
    };
    this.emit();
  }

  async commitInpaintMaskPng(params: {
    readonly filename: string;
    readonly dataBase64: string;
    readonly clientMaskAreaRatio: number;
    readonly featherPx?: number;
    readonly refineIntent?: InpaintRefineIntent;
    readonly sessionId?: number;
  }): Promise<boolean> {
    if (!this.transport.uploadInputImage) {
      this.flashStatus('当前环境不支持上传手绘遮罩 PNG');
      return false;
    }

    // W3-05: Capture session token, workspace identity/version, target block & refineContext BEFORE await
    const capturedModal = this.inpaintModal;
    const wasModalOpen = capturedModal.open;
    if (params.sessionId !== undefined && (!wasModalOpen || params.sessionId !== capturedModal.sessionId)) {
      return false;
    }
    const capturedSessionId = capturedModal.sessionId;
    const capturedWorkspaceId = wasModalOpen
      ? (capturedModal.boundWorkspaceId ?? this.workspace.workspaceId)
      : this.workspace.workspaceId;
    const capturedWorkspaceVersion = wasModalOpen
      ? capturedModal.boundWorkspaceVersion
      : this.localWorkspaceVersion;
    const capturedStageSelectionVersion = wasModalOpen
      ? capturedModal.boundStageSelectionVersion
      : this.stageSelectionVersion;
    const capturedTargetBlockId = capturedModal.targetBlockId;
    const capturedRefineContext = capturedModal.refineContext;

    try {
      const res = await this.transport.uploadInputImage({
        filename: params.filename,
        dataBase64: params.dataBase64,
      });

      // W3-05 / W3R-08: Drop stale/cancelled commits if modal was closed/reopened,
      // workspace was mutated or replaced in-place, OR stage artwork/imageIndex switched mid-flight!
      if (
        (wasModalOpen && !this.inpaintModal.open) ||
        this.inpaintModal.sessionId !== capturedSessionId ||
        this.workspace.workspaceId !== capturedWorkspaceId ||
        this.localWorkspaceVersion !== capturedWorkspaceVersion ||
        this.stageSelectionVersion !== capturedStageSelectionVersion
      ) {
        return false;
      }

      if (!res.ok || !res.relativePath) {
        this.flashStatus(res.error ?? '手绘遮罩 PNG 安全校验未通过');
        return false;
      }

      // W3-06: NEVER promote client-side estimate to `maskAreaKnown = true` when Host measurement is unknown!
      const hostMaskKnown =
        res.maskAreaKnown === true &&
        typeof res.maskAreaRatio === 'number' &&
        Number.isFinite(res.maskAreaRatio) &&
        res.maskAreaRatio >= 0 &&
        res.maskAreaRatio <= 1;
      const authoritativeRatio = hostMaskKnown ? res.maskAreaRatio! : undefined;

      const mounted = mountInputImageIntoWorkspace(this.workspace, {
        target: 'inpaint',
        relativePath: res.relativePath,
        ...(capturedTargetBlockId ? { targetBlockId: capturedTargetBlockId } : {}),
        frozenRelPath: res.frozenRelPath ?? null,
        maskPath: res.relativePath,
        maskAreaKnown: hostMaskKnown,
        ...(authoritativeRatio !== undefined ? { maskAreaRatio: authoritativeRatio } : {}),
        ...(res.maskFingerprint ? { maskFingerprint: res.maskFingerprint } : {}),
        ...(res.maskFrozenPath ? { maskFrozenPath: res.maskFrozenPath } : {}),
      });

      const intent: InpaintRefineIntent = params.refineIntent ?? 'free';
      const hinted = applyInpaintRefineIntentHints(params.featherPx===undefined ? mounted.workspace
        : updateBlockParam(mounted.workspace,mounted.mountedBlockId,'featherPx',params.featherPx), intent);
      // Refine flows must never auto-run: keep the 「先审积木再跑」 gate on the mounted AST
      const gated =
        capturedRefineContext && hinted.gateMode === 'auto_run'
          ? setWorkspaceGateMode(hinted, 'review_first')
          : hinted;
      const intentLabel = intent === 'free' ? null : REFINE_INTENT_HINTS[intent].labelZh;

      this.commitWorkspace(
        gated,
        intentLabel ? `应用局部精修遮罩（${intentLabel}）` : '应用手绘局部重绘遮罩',
        {
          markDirty: true,
          highlightBlockIds: [mounted.mountedBlockId],
        },
      );
      this.selectedBlockId = mounted.mountedBlockId;
      this.inpaintSessionSeq += 1;
      this.inpaintModal = {
        ...DEFAULT_INPAINT_MODAL_STATE,
        sessionId: this.inpaintSessionSeq,
      };
      const ratioSummary =
        authoritativeRatio !== undefined
          ? `涂抹 ${Math.round(authoritativeRatio * 100)}%`
          : '遮罩占比待后端实测（Krea 2 红线按未知大遮罩保守拦截）';
      this.flashStatus(
        capturedRefineContext
          ? `局部精修已就绪（${ratioSummary}${intentLabel ? ` · 已补「${intentLabel}」提示词` : ''}），确认积木后再点「生成」`
          : `手绘 RGBA 遮罩已无损导入（${ratioSummary}），已自动挂载至局部重绘积木`,
      );
      this.emit();
      return true;
    } catch (err) {
      if (!this.inpaintModal.open || this.inpaintModal.sessionId !== capturedSessionId) {
        return false;
      }
      this.flashStatus(err instanceof Error ? err.message : '上传手绘遮罩异常');
      return false;
    }
  }

}
