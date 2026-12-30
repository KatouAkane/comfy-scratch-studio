import {
  type BatchSweepCellRuntime,
  type BatchSweepMode,
  type BatchSweepPlanRequest,
  type BatchSweepPreviewResult,
  type ModelArch,
  type SeedDrawCount,
} from '../../shared/index.js';
import { StudioEvents } from './studio-events.js';

export * from './studio-types.js';
export * from './host-transport.js';
export { LEARNING_MODE_STORAGE_KEY } from './studio-defaults.js';
export { applyInpaintRefineIntentHints } from './refine-hints.js';
export { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
export type { EpDraftPreview, CspackPreview, CspackImportPreview } from './creative-store.js';

export class StudioStore extends StudioEvents {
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
