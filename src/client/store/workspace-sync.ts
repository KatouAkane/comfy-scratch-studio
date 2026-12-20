import { type ScratchWorkspaceAst } from '../../shared/index.js';
import { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
import { WorkspaceRecovery } from './workspace-recovery.js';

export abstract class WorkspaceSync extends WorkspaceRecovery {
  protected scheduleWorkspaceSync(
    ast: ScratchWorkspaceAst,
    options?: { readonly preserveDraftOnFailure?: boolean },
  ): void {
    this.lastSyncedUpdatedAt = ast.updatedAt;
    if (!this.transport.putWorkspace) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    // W3R-09: While an active refine request is orchestrating archive restore / review_first gate / reconciliation,
    // do not fire a racing debounced PUT (refine captures & reconciles all localUserEditSeq mutations itself).
    if (this.activeRefineRequestCount > 0) {
      this.syncTimer = null;
      return;
    }
    if (!options?.preserveDraftOnFailure) {
      this.pendingRecoveryAfterInflightSync = false;
    }
    // W3R-03: Capture baseRevision & edit baseline AST AT EDIT TIME from the PAIRED synced baseline
    // (NEVER from an unadopted newer `hostWorkspaceRevision`!), so a stale canvas can NEVER send a newer revision!
    const effectiveBaselineRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.latestAuthoritativeHostSnapshot
          ? 0
          : this.hostWorkspaceRevision;
    if (this.pendingEditBaseRevision === null && effectiveBaselineRev > 0) {
      this.pendingEditBaseRevision = effectiveBaselineRev;
    }
    const editBaseRevision =
      this.pendingEditBaseRevision ?? (effectiveBaselineRev > 0 ? effectiveBaselineRev : undefined);
    const editBaselineAst = this.syncedBaselineWorkspace;
    let expectedLocalVersion = this.localWorkspaceVersion;
    this.syncAttemptSeq += 1;
    let attemptId = this.syncAttemptSeq;

    const sendPutWithConflictReconcile = async (
      payloadAst: ScratchWorkspaceAst,
      baselineAst: ScratchWorkspaceAst,
      baseRev: number | undefined,
      retriesLeft: number,
    ): Promise<void> => {
      this.pendingWorkspaceSyncCount += 1;
      let wasSupersededAttempt = false;
      try {
        const res = await Promise.resolve(
          this.transport.putWorkspace?.(
            payloadAst,
            baseRev !== undefined ? { baseRevision: baseRev } : undefined,
          ),
        );
        if (!res || typeof res !== 'object') return;
        const resRev =
          typeof res.workspaceRevision === 'number' && Number.isFinite(res.workspaceRevision) && res.workspaceRevision > 0
            ? res.workspaceRevision
            : 0;
        if (res.workspace && resRev > 0) {
          this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        } else if (resRev > 0) {
          this.recordHostRevision(resRev);
        }

        if (res.ok === false && res.status === 409) {
          // Newer local edit already superseded this attempt
          if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
            wasSupersededAttempt = true;
            return;
          }
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision >= resRev
              ? this.latestAuthoritativeHostSnapshot
              : res.workspace && resRev > 0
                ? { workspace: res.workspace, revision: resRev }
                : null;
          const latestHostAst = latestPair?.workspace ?? res.workspace;
          const latestHostRev =
            latestPair?.revision ?? (resRev > 0 ? resRev : this.syncedBaselineRevision);

          if (latestHostAst && retriesLeft > 0 && latestHostRev > 0) {
            // W3R-03: Replay ONLY the concrete local diff from `baselineAst` onto `latestHostAst`,
            // preserving the other side's edits on different blocks/fields!
            const prevWorkspaceBeforeMerge = this.workspace;
            const merge = reconcileWorkspaceEditsFromBaseline(baselineAst, payloadAst, latestHostAst);
            if (merge.ok && merge.mergedWorkspace) {
              const reconciledAst = merge.mergedWorkspace;
              // W3R-08 / W3R-10: Route in-place 409 reconciliation through adoptAuthoritativeWorkspace so
              // `localWorkspaceVersion` bumps (invalidating slow inpaint uploads) & LoRA arch reconciles!
              this.recordAuthoritativeHostSnapshot(latestHostAst, latestHostRev);
              this.adoptAuthoritativeWorkspace(reconciledAst, {
                workspaceRevision: latestHostRev,
                updateBaseline: false,
                clearPendingBase: false,
                recordAuthoritative: false,
              });
              this.syncedBaselineWorkspace = latestHostAst;
              this.syncedBaselineRevision = latestHostRev;
              this.pendingEditBaseRevision = latestHostRev;
              expectedLocalVersion = this.localWorkspaceVersion;
              this.consumePendingAgentUpdateNotice(latestHostRev, 'merged', prevWorkspaceBeforeMerge);
              this.emit();
              await sendPutWithConflictReconcile(
                reconciledAst,
                latestHostAst,
                latestHostRev,
                retriesLeft - 1,
              );
              return;
            }

            // Same-field conflict: preserve recoverable local draft instead of silently discarding!
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: latestHostAst,
              hostRevision: latestHostRev,
              conflictingFields: merge.conflictingFields,
              reasonZh: `检测到同字段编辑冲突（${merge.conflictingFields.join(', ')}），已同步后端最新画布并完整保留您的本地草稿（可一键恢复）`,
            });
            this.consumePendingAgentUpdateNotice(latestHostRev, 'conflict_draft', prevWorkspaceBeforeMerge);
            this.emit();
            return;
          }

          // Second consecutive 409 (or missing Host AST): preserve recoverable local draft!
          if (latestHostAst) {
            const prevWorkspaceBeforeConflict = this.workspace;
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: latestHostAst,
              hostRevision: latestHostRev,
              conflictingFields: ['workspace.concurrent_conflict'],
              reasonZh:
                res.error ??
                '画布连续版本冲突，已同步后端最新状态并保留您的本地草稿（可一键恢复后重试）',
            });
            this.consumePendingAgentUpdateNotice(
              latestHostRev,
              'conflict_draft',
              prevWorkspaceBeforeConflict,
            );
          } else {
            this.flashStatus(res.error ?? '画布版本冲突，本地草稿已保留，请重试保存');
          }
          this.emit();
          return;
        }

        if (res.ok !== false) {
          const syncedAst = res.workspace ?? payloadAst;
          if (resRev > 0) {
            this.recordAuthoritativeHostSnapshot(syncedAst, resRev);
          }

          // W3R-03 / W3R-10: Check whether a NEWER Host SSE snapshot arrived while this PUT was in flight!
          const effectiveCompareRev =
            resRev > 0 ? resRev : (baseRev ?? this.syncedBaselineRevision);
          const newerHost =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision > effectiveCompareRev
              ? this.latestAuthoritativeHostSnapshot
              : null;

          if (newerHost) {
            // If another newer PUT is already in flight, let that newer attempt reconcile against `newerHost`.
            if (this.pendingWorkspaceSyncCount > 1) {
              wasSupersededAttempt = true;
              return;
            }
            // If a newer sync/adoption already settled `newerHost.revision` cleanly (or preserved conflictDraft),
            // do not re-reconcile or overwrite it when this delayed older PUT 200 arrives.
            if (
              this.syncedBaselineRevision >= newerHost.revision &&
              this.localUserEditSeq === this.lastSyncedUserEditSeq
            ) {
              return;
            }
            const hasNewerLocalEdits =
              attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion;
            const prevWorkspaceBeforeNewerHost = this.workspace;
            if (!hasNewerLocalEdits) {
              // No further local edits since our committed PUT -> immediately adopt the newer paired Host snapshot
              // (preserving B's edits AND triggering unified LoRA trending arch refresh!).
              this.adoptAuthoritativeWorkspace(newerHost.workspace, {
                workspaceRevision: newerHost.revision,
              });
              this.consumePendingAgentUpdateNotice(
                newerHost.revision,
                'adopted',
                prevWorkspaceBeforeNewerHost,
              );
              this.emit();
              return;
            }

            // Local user edited AGAIN while our older PUT 200 was delayed and newer SSE arrived!
            // `syncedAst` (what our PUT actually committed at `resRev`) is the exact common ancestor of
            // `this.workspace` (subsequent local edits) and `newerHost.workspace` (subsequent remote edits).
            if (this.syncTimer) {
              clearTimeout(this.syncTimer);
              this.syncTimer = null;
            }
            const merge = reconcileWorkspaceEditsFromBaseline(
              syncedAst,
              this.workspace,
              newerHost.workspace,
            );
            if (merge.ok && merge.mergedWorkspace && retriesLeft > 0) {
              const reconciledAst = merge.mergedWorkspace;
              this.adoptAuthoritativeWorkspace(reconciledAst, {
                workspaceRevision: newerHost.revision,
                updateBaseline: false,
                clearPendingBase: false,
                recordAuthoritative: false,
              });
              this.syncedBaselineWorkspace = newerHost.workspace;
              this.syncedBaselineRevision = newerHost.revision;
              this.pendingEditBaseRevision = newerHost.revision;
              this.syncAttemptSeq += 1;
              attemptId = this.syncAttemptSeq;
              expectedLocalVersion = this.localWorkspaceVersion;
              this.consumePendingAgentUpdateNotice(
                newerHost.revision,
                'merged',
                prevWorkspaceBeforeNewerHost,
              );
              this.emit();
              await sendPutWithConflictReconcile(
                reconciledAst,
                newerHost.workspace,
                newerHost.revision,
                retriesLeft - 1,
              );
              return;
            }

            // Unmergeable local edit against newer Host snapshot -> preserve recoverable conflictDraft & adopt newer Host!
            this.preserveConflictDraft({
              draftWorkspace: this.workspace,
              baselineWorkspace: syncedAst,
              hostWorkspace: newerHost.workspace,
              hostRevision: newerHost.revision,
              conflictingFields:
                merge.conflictingFields.length > 0
                  ? merge.conflictingFields
                  : ['workspace.concurrent_conflict'],
              reasonZh:
                merge.conflictingFields.length > 0
                  ? `检测到并发同字段冲突（${merge.conflictingFields.join(', ')}），已采纳后端最新画布并完整保留您的本地草稿（可一键恢复）`
                  : '检测到并发画布更新冲突，已采纳后端最新画布并保留您的本地草稿（可一键恢复）',
            });
            this.consumePendingAgentUpdateNotice(
              newerHost.revision,
              'conflict_draft',
              prevWorkspaceBeforeNewerHost,
            );
            this.emit();
            return;
          }

          if (attemptId === this.syncAttemptSeq && this.localWorkspaceVersion === expectedLocalVersion) {
            const prevRev = this.hostWorkspaceRevision;
            this.syncedBaselineWorkspace = syncedAst;
            if (resRev > 0) {
              this.syncedBaselineRevision = resRev;
            }
            this.lastSyncedUserEditSeq = this.localUserEditSeq;
            this.pendingEditBaseRevision = null;
            this.lastSyncedUpdatedAt = syncedAst.updatedAt;
            if (resRev > 0 && this.hostWorkspaceRevision >= prevRev) {
              this.emit();
            }
          } else {
            // W3R6-06: This older PUT succeeded on Host while newer local edits (e.g. prompt B) already exist.
            // Advance the synced baseline to what Host just committed (`syncedAst` @ `resRev`) WITHOUT advancing
            // `lastSyncedUserEditSeq`, so any rescheduled conditional save for B chains cleanly onto `resRev`!
            wasSupersededAttempt = true;
            if (resRev >= this.syncedBaselineRevision) {
              this.syncedBaselineWorkspace = syncedAst;
              if (resRev > 0) {
                this.syncedBaselineRevision = resRev;
                this.pendingEditBaseRevision = resRev;
              }
              this.lastSyncedUpdatedAt = syncedAst.updatedAt;
            }
          }
          return;
        }

        if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
          wasSupersededAttempt = true;
        }

        const shouldPreserveRecoveryDraft =
          Boolean(options?.preserveDraftOnFailure) || this.pendingRecoveryAfterInflightSync;

        const preserveRecoveryDraft = (reasonText: string): void => {
          if (
            !shouldPreserveRecoveryDraft ||
            attemptId !== this.syncAttemptSeq ||
            this.localWorkspaceVersion !== expectedLocalVersion ||
            this.conflictDraft !== null
          ) {
            return;
          }
          this.pendingRecoveryAfterInflightSync = false;
          const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
          if (fallbackHostPair && fallbackHostPair.revision > this.syncedBaselineRevision) {
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair.workspace,
              hostRevision: fallbackHostPair.revision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
            });
          } else {
            this.conflictDraft = {
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
              hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
              createdAt: new Date(this.now()).toISOString(),
            };
            this.flashStatus(reasonText);
          }
          this.emit();
        };

        if (shouldPreserveRecoveryDraft && !wasSupersededAttempt) {
          preserveRecoveryDraft(
            res.error ??
              '画布补救同步失败，已完整保留您的本地草稿（可一键恢复后重试保存）',
          );
          return;
        }
        if (!wasSupersededAttempt) {
          this.flashStatus(res.error ?? '画布同步后端失败，请重试保存');
          this.emit();
        }
      } catch {
        // Offline / transient network error
        if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
          wasSupersededAttempt = true;
        }
        const shouldPreserveRecoveryDraft =
          Boolean(options?.preserveDraftOnFailure) || this.pendingRecoveryAfterInflightSync;
        if (
          shouldPreserveRecoveryDraft &&
          attemptId === this.syncAttemptSeq &&
          this.localWorkspaceVersion === expectedLocalVersion &&
          this.conflictDraft === null
        ) {
          this.pendingRecoveryAfterInflightSync = false;
          const reasonText =
            '后端暂时不可达，未确认的画布编辑已保留为可恢复本地草稿，网络恢复后可一键恢复并保存';
          const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
          if (fallbackHostPair && fallbackHostPair.revision > this.syncedBaselineRevision) {
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair.workspace,
              hostRevision: fallbackHostPair.revision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
            });
          } else {
            this.conflictDraft = {
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
              hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
              createdAt: new Date(this.now()).toISOString(),
            };
            this.flashStatus(reasonText);
          }
          this.emit();
        }
      } finally {
        this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
        this.flushDeferredRecoveryAfterSyncSettles(wasSupersededAttempt);
      }
    };

    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      const useOwnCommittedBaseline = this.syncedBaselineRevision > (editBaseRevision ?? 0);
      const effectiveAstBaseline = useOwnCommittedBaseline ? this.syncedBaselineWorkspace : editBaselineAst;
      const effectiveRevBaseline = useOwnCommittedBaseline ? this.syncedBaselineRevision : editBaseRevision;
      void sendPutWithConflictReconcile(ast, effectiveAstBaseline, effectiveRevBaseline, 1);
    }, 180);
  }
}
