import type { ScratchWorkspaceAst } from '../../shared/index.js';
import { setWorkspaceGateMode } from './workspace-ops.js';
import type { InpaintRefineContext, InpaintRefineRequest } from './studio-types.js';
import { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
import { EnvironmentStore } from './environment-store.js';

export abstract class InpaintRefineStore extends EnvironmentStore {
  abstract closeGalleryDrawer(): void;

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
}
