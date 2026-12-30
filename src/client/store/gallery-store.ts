import { mountInputImageIntoWorkspace } from '../../compiler/index.js';
import type { GallerySendToInputTarget } from '../../shared/index.js';
import {
  encodeNonInterlacedRgbaPng,
  synthesizeNonDestructiveRgba,
  uint8ArrayToBase64,
} from '../inpaint/rgba-mask-synth.js';
import { buildFeatheredOverlayAlpha, featheredAreaRatio } from '../inpaint/mask-geometry.js';
import { updateBlockParam, setWorkspaceGateMode } from './workspace-ops.js';
import type { StageCompareAnchor, InpaintRefineIntent, InpaintRefineRequest } from './studio-types.js';
import { DEFAULT_INPAINT_MODAL_STATE } from './studio-defaults.js';
import { REFINE_INTENT_HINTS, applyInpaintRefineIntentHints } from './refine-hints.js';
import { InpaintRefineStore } from './inpaint-refine-store.js';

export class GalleryStore extends InpaintRefineStore {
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
