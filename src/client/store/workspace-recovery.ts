import { inferWorkspaceChainArch, type CompileOutput, type ScratchWorkspaceAst } from '../../shared/index.js';
import { setWorkspaceGateMode } from './workspace-ops.js';
import { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
import { WorkspaceState } from './workspace-state.js';

export abstract class WorkspaceRecovery extends WorkspaceState {
  async syncWorkspaceFromHost(): Promise<void> {
    if (!this.transport.fetchWorkspace) return;
    try {
      const data = await this.transport.fetchWorkspace();
      if (!data?.workspace) return;
      const rev =
        typeof data.workspaceRevision === 'number' && data.workspaceRevision > 0
          ? data.workspaceRevision
          : null;
      const outcome = this.reconcileIncomingAuthoritativeWorkspace(
        data.workspace,
        rev,
        'snapshot',
      );
      if (outcome === 'adopted' || outcome === 'merged' || outcome === 'conflict_draft') {
        this.emit();
      }
    } catch {
      // Best-effort refresh; SSE remains the authoritative live stream
    }
  }

  protected recordHostRevision(rev: unknown): void {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      this.hostWorkspaceRevision = Math.max(this.hostWorkspaceRevision, rev);
    }
  }

  /**
   * W3R-03 / W3R-09 / W3R-10: Always store the highest-revision authoritative Host AST and revision
   * as an atomic pair so an in-flight PUT or slow GET can NEVER combine an older AST with a newer revision.
   */
  protected recordAuthoritativeHostSnapshot(
    workspace: ScratchWorkspaceAst,
    rev: unknown,
  ): void {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      if (
        !this.latestAuthoritativeHostSnapshot ||
        rev > this.latestAuthoritativeHostSnapshot.revision ||
        (rev === this.latestAuthoritativeHostSnapshot.revision &&
          workspace.updatedAt !== this.latestAuthoritativeHostSnapshot.workspace.updatedAt)
      ) {
        this.latestAuthoritativeHostSnapshot = { workspace, revision: rev };
      }
      this.hostWorkspaceRevision = Math.max(
        this.hostWorkspaceRevision,
        this.latestAuthoritativeHostSnapshot.revision,
      );
    }
  }

  protected adoptAuthoritativeWorkspace(
    nextAst: ScratchWorkspaceAst,
    options?: {
      readonly compiled?: CompileOutput;
      readonly workspaceRevision?: number;
      readonly markSynced?: boolean;
      readonly updateBaseline?: boolean;
      readonly clearPendingBase?: boolean;
      readonly recordAuthoritative?: boolean;
    },
  ): void {
    const prevArch = inferWorkspaceChainArch(this.workspace);
    this.workspace = nextAst;
    this.localWorkspaceVersion += 1;
    this.compiled = options?.compiled ?? this.compileForDevice(nextAst);
    if (options?.markSynced !== false) {
      this.lastSyncedUpdatedAt = nextAst.updatedAt;
    }
    if (options?.recordAuthoritative !== false) {
      this.recordAuthoritativeHostSnapshot(nextAst, options?.workspaceRevision);
    } else {
      this.recordHostRevision(options?.workspaceRevision);
    }
    if (options?.updateBaseline !== false) {
      this.syncedBaselineWorkspace = nextAst;
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      if (
        typeof options?.workspaceRevision === 'number' &&
        Number.isFinite(options.workspaceRevision) &&
        options.workspaceRevision > 0
      ) {
        this.syncedBaselineRevision = options.workspaceRevision;
      }
    }
    if (options?.clearPendingBase !== false) {
      this.pendingEditBaseRevision = null;
    }
    this.reconcileLoraTrendingForWorkspaceArchChange(prevArch);
  }

  protected hasUncommittedLocalWorkspaceEdits(): boolean {
    return (
      this.localUserEditSeq !== this.lastSyncedUserEditSeq &&
      this.workspace !== this.syncedBaselineWorkspace
    );
  }

  /**
   * W3R-03 / W3R-10 / W3R6-05: Unified authoritative workspace reconciliation for `snapshot`
   * (including SSE reconnect), regular `workspace_updated`, and `agent_tool` envelopes.
   * ALWAYS persists the highest-revision `(AST, revision)` pair FIRST (before dirty / undo-history /
   * in-flight checks), then adopts, 3-way merges, defers, or preserves `conflictDraft`.
   */
  protected reconcileIncomingAuthoritativeWorkspace(
    incoming: ScratchWorkspaceAst,
    incomingRev: number | null,
    kind: 'snapshot' | 'workspace_updated',
    preserveDraftOnFailure = false,
  ): 'ignored' | 'deferred' | 'adopted' | 'merged' | 'conflict_draft' {
    const prevHostRev = this.hostWorkspaceRevision;
    if (incomingRev !== null && prevHostRev > 0 && incomingRev < prevHostRev) {
      return 'ignored';
    }
    if (incomingRev !== null && incomingRev > 0) {
      this.recordAuthoritativeHostSnapshot(incoming, incomingRev);
    }

    if (incomingRev === null) {
      if (
        this.syncTimer !== null ||
        this.pendingWorkspaceSyncCount > 0 ||
        this.activeRefineRequestCount > 0
      ) {
        return 'deferred';
      }
      if (
        this.lastSyncedUpdatedAt &&
        Date.parse(incoming.updatedAt) < Date.parse(this.lastSyncedUpdatedAt)
      ) {
        return 'ignored';
      }
      if (
        this.inpaintModal.open &&
        this.inpaintModal.refineContext &&
        this.workspace.gateMode === 'review_first' &&
        incoming.gateMode === 'auto_run'
      ) {
        return 'ignored';
      }
      if (kind === 'snapshot' && (this.dirtyFromPreset || this.past.length > 0)) {
        return 'ignored';
      }
    }

    if (
      this.syncTimer !== null ||
      this.pendingWorkspaceSyncCount > 0 ||
      this.activeRefineRequestCount > 0
    ) {
      if (this.inpaintModal.open && incomingRev !== null && incomingRev > prevHostRev) {
        this.localWorkspaceVersion += 1;
      }
      return 'deferred';
    }

    const isNewerThanSyncedBaseline =
      (incomingRev !== null && incomingRev > 0 && incomingRev > this.syncedBaselineRevision) ||
      (incoming.updatedAt !== this.syncedBaselineWorkspace.updatedAt &&
        incoming.updatedAt !== this.lastSyncedUpdatedAt);

    if (this.hasUncommittedLocalWorkspaceEdits()) {
      if (!isNewerThanSyncedBaseline) {
        if (incomingRev !== null && incomingRev > 0 && this.syncedBaselineRevision === 0) {
          this.syncedBaselineWorkspace = incoming;
          this.syncedBaselineRevision = incomingRev;
        }
        return 'ignored';
      }

      const merge = reconcileWorkspaceEditsFromBaseline(
        this.syncedBaselineWorkspace,
        this.workspace,
        incoming,
      );
      if (merge.ok && merge.mergedWorkspace) {
        const reconciledAst = merge.mergedWorkspace;
        this.adoptAuthoritativeWorkspace(reconciledAst, {
          workspaceRevision: incomingRev ?? undefined,
          updateBaseline: false,
          clearPendingBase: false,
          recordAuthoritative: false,
        });
        this.syncedBaselineWorkspace = incoming;
        if (incomingRev !== null && incomingRev > 0) {
          this.syncedBaselineRevision = incomingRev;
          this.pendingEditBaseRevision = incomingRev;
        }
        if (this.transport.putWorkspace) {
          this.scheduleWorkspaceSync(reconciledAst, { preserveDraftOnFailure });
        }
        return 'merged';
      }

      this.preserveConflictDraft({
        draftWorkspace: this.workspace,
        baselineWorkspace: this.syncedBaselineWorkspace,
        hostWorkspace: incoming,
        hostRevision: incomingRev ?? this.syncedBaselineRevision,
        conflictingFields:
          merge.conflictingFields.length > 0
            ? merge.conflictingFields
            : ['workspace.concurrent_conflict'],
        reasonZh:
          merge.conflictingFields.length > 0
            ? `重连同步检测到同字段冲突（${merge.conflictingFields.join(', ')}），已采纳后端最新画布并完整保留您的本地草稿（可一键恢复）`
            : '重连同步检测到画布更新冲突，已采纳后端最新画布并保留您的本地草稿（可一键恢复）',
      });
      return 'conflict_draft';
    }

    if (
      incoming.updatedAt !== this.lastSyncedUpdatedAt ||
      (incomingRev !== null && incomingRev > 0 && incomingRev > this.syncedBaselineRevision) ||
      (incomingRev !== null && incomingRev > prevHostRev)
    ) {
      this.adoptAuthoritativeWorkspace(incoming, {
        workspaceRevision: incomingRev ?? undefined,
      });
      return 'adopted';
    }
    if (incomingRev !== null && incomingRev > 0) {
      this.syncedBaselineWorkspace = incoming;
      this.syncedBaselineRevision = Math.max(this.syncedBaselineRevision, incomingRev);
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
    }
    return 'ignored';
  }

  protected applyAgentWorkspaceSideEffects(
    outcome: 'adopted' | 'merged' | 'conflict_draft',
    prevWorkspace: ScratchWorkspaceAst,
    notice: {
      readonly changedBlockIds: readonly string[];
      readonly actionSummaryZh?: string;
    },
  ): void {
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: prevWorkspace,
        labelZh: notice.actionSummaryZh ? `AI 编辑：${notice.actionSummaryZh}` : '助手拼装积木',
        timestamp: this.now(),
      },
    ];
    this.future = [];
    this.dirtyFromPreset = true;
    if (notice.changedBlockIds.length > 0) {
      this.flashHighlight(notice.changedBlockIds);
    }
    if (outcome === 'adopted') {
      this.showUndoToast(
        notice.actionSummaryZh ? `助手已更新积木：${notice.actionSummaryZh}` : '助手已更新积木画布',
      );
    } else if (outcome === 'merged') {
      this.showUndoToast(
        notice.actionSummaryZh
          ? `已合并助手的修改与本地编辑：${notice.actionSummaryZh}`
          : '已合并助手的修改与本地编辑',
      );
    }
  }

  protected consumePendingAgentUpdateNotice(
    resolvedHostRev: number,
    outcome: 'adopted' | 'merged' | 'conflict_draft',
    prevWorkspace: ScratchWorkspaceAst,
  ): void {
    const notice = this.pendingAgentUpdateNotice;
    if (!notice) return;
    if (resolvedHostRev > 0 && notice.revision > 0 && resolvedHostRev < notice.revision) {
      return;
    }
    this.pendingAgentUpdateNotice = null;
    this.applyAgentWorkspaceSideEffects(outcome, prevWorkspace, notice);
  }

  protected saveRefineFailureRecoveryDraft(): void {
    const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
    this.conflictDraft = {
      draftWorkspace: this.workspace,
      baselineWorkspace: this.syncedBaselineWorkspace,
      hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
      hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
      conflictingFields: ['workspace.refine_gate_failed'],
      reasonZh: '进入精修失败，已保留您未同步的本地草稿（可一键恢复）',
      createdAt: new Date(this.now()).toISOString(),
    };
    this.emit();
  }

  /**
   * W3R6-06: Whenever an in-flight workspace PUT / preset sync finishes and drops `pendingWorkspaceSyncCount`
   * to zero, verify whether newer uncommitted local edits remain without an armed save timer (for example,
   * when an earlier PUT A was in flight while B's debounce timer was cancelled by a failed refine request).
   */
  protected flushDeferredRecoveryAfterSyncSettles(wasSupersededAttempt: boolean): void {
    if (
      this.pendingWorkspaceSyncCount !== 0 ||
      this.activeRefineRequestCount !== 0 ||
      this.syncTimer !== null ||
      this.conflictDraft !== null ||
      !this.hasUncommittedLocalWorkspaceEdits()
    ) {
      if (this.pendingWorkspaceSyncCount === 0 && !this.hasUncommittedLocalWorkspaceEdits()) {
        this.pendingRecoveryAfterInflightSync = false;
      }
      return;
    }
    const host = this.latestAuthoritativeHostSnapshot;
    if (
      host &&
      host.revision > this.syncedBaselineRevision &&
      (!this.pendingAgentUpdateNotice || host.revision >= this.pendingAgentUpdateNotice.revision)
    ) {
      const previous = this.workspace;
      const outcome = this.reconcileIncomingAuthoritativeWorkspace(
        host.workspace,
        host.revision,
        'workspace_updated',
        true,
      );
      if (outcome === 'merged' || outcome === 'adopted' || outcome === 'conflict_draft') {
        if (outcome === 'adopted' || outcome === 'conflict_draft') {
          this.pendingRecoveryAfterInflightSync = false;
        }
        this.consumePendingAgentUpdateNotice(host.revision, outcome, previous);
        this.emit();
        return;
      }
    }
    if (!this.pendingRecoveryAfterInflightSync && !wasSupersededAttempt) {
      return;
    }
    const preserveDraft = this.pendingRecoveryAfterInflightSync;
    this.pendingRecoveryAfterInflightSync = false;
    if (this.transport.putWorkspace) {
      this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: preserveDraft });
    } else {
      this.saveRefineFailureRecoveryDraft();
    }
  }

  /**
   * W3R-08: Single unified stage selection mutator so manual switches, generation auto-select,
   * live preview SSE, deadlock events, and gallery deletion all deterministically bump
   * `stageSelectionVersion` whenever the stage's active artwork/index changes.
   */
  protected setStageSelection(next: {
    readonly jobId?: string | null;
    readonly galleryEntryId?: string | null;
    readonly imageIndex?: number;
    readonly markManualSelectEditVersion?: boolean;
    readonly forceBumpVersion?: boolean;
  }): boolean {
    const nextJobId = next.jobId !== undefined ? next.jobId : this.selectedStageJobId;
    const nextGalleryEntryId =
      next.galleryEntryId !== undefined ? next.galleryEntryId : this.selectedGalleryEntryId;
    const nextImageIndex =
      next.imageIndex !== undefined
        ? Math.max(0, Math.trunc(next.imageIndex))
        : this.selectedImageIndex;
    const changed =
      this.selectedStageJobId !== nextJobId ||
      this.selectedGalleryEntryId !== nextGalleryEntryId ||
      this.selectedImageIndex !== nextImageIndex;
    if (!changed && !next.forceBumpVersion) {
      return false;
    }
    this.selectedStageJobId = nextJobId;
    this.selectedGalleryEntryId = nextGalleryEntryId;
    this.selectedImageIndex = nextImageIndex;
    this.stageSelectionVersion += 1;
    if (next.markManualSelectEditVersion) {
      this.lastStageSelectionEditVersion = this.localWorkspaceVersion;
    }
    return true;
  }

  protected preserveConflictDraft(params: {
    readonly draftWorkspace: ScratchWorkspaceAst;
    readonly baselineWorkspace: ScratchWorkspaceAst;
    readonly hostWorkspace: ScratchWorkspaceAst;
    readonly hostRevision: number;
    readonly conflictingFields: readonly string[];
    readonly reasonZh: string;
  }): void {
    this.conflictDraft = {
      draftWorkspace: params.draftWorkspace,
      baselineWorkspace: params.baselineWorkspace,
      hostWorkspace: params.hostWorkspace,
      hostRevision: params.hostRevision,
      conflictingFields: [...params.conflictingFields],
      reasonZh: params.reasonZh,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: params.draftWorkspace,
        labelZh: '冲突保留的本地草稿',
        timestamp: this.now(),
      },
    ];
    this.future = [];
    this.adoptAuthoritativeWorkspace(params.hostWorkspace, {
      workspaceRevision: params.hostRevision,
    });
    this.flashStatus(params.reasonZh);
  }

  restoreConflictDraft(): boolean {
    const draft = this.conflictDraft;
    if (!draft) return false;
    // Preserve Host's authoritative review_first lock when restoring a conflicted draft!
    const restoredAst =
      this.workspace.gateMode === 'review_first' && draft.draftWorkspace.gateMode === 'auto_run'
        ? setWorkspaceGateMode(draft.draftWorkspace, 'review_first')
        : draft.draftWorkspace;
    this.conflictDraft = null;
    if (restoredAst === this.workspace) {
      this.localWorkspaceVersion += 1;
      this.localUserEditSeq += 1;
      this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: true });
    } else {
      this.commitWorkspace(restoredAst, '恢复冲突前本地草稿', { markDirty: true });
    }
    this.flashStatus('已恢复冲突前的本地草稿，正在按最新画布版本重新同步');
    this.emit();
    return true;
  }

  dismissConflictDraft(): void {
    if (!this.conflictDraft) return;
    this.conflictDraft = null;
    this.emit();
  }
}
