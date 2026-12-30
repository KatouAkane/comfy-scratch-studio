import { type QueueJobRecord, type StagePopoutInfoPayload } from '../../shared/index.js';
import { setWorkspaceHardwareTier, updateBlockParam } from './workspace-ops.js';
import { WorkspaceSync } from './workspace-sync.js';

export abstract class StageQueueStore extends WorkspaceSync {
  selectStageJob(jobId: string | null, imageIndex = 0): void {
    if (
      !this.setStageSelection({
        jobId,
        galleryEntryId: null,
        imageIndex,
        markManualSelectEditVersion: true,
      })
    ) {
      return;
    }
    this.emit();
  }

  selectGalleryArtworkOnStage(entryId: string | null, imageIndex = 0): void {
    const nextJobId = entryId
      ? (this.gallery.entries.find((e) => e.entryId === entryId)?.jobId ?? this.selectedStageJobId)
      : this.selectedStageJobId;
    if (
      !this.setStageSelection({
        jobId: nextJobId,
        galleryEntryId: entryId,
        imageIndex,
        markManualSelectEditVersion: true,
      })
    ) {
      return;
    }
    this.emit();
  }

  setSelectedImageIndex(imageIndex: number): void {
    if (!this.setStageSelection({ imageIndex })) return;
    this.emit();
  }

  setPipStageOpen(open: boolean): void {
    if (this.pipStageOpen === open) return;
    this.pipStageOpen = open;
    this.emit();
  }

  togglePipStage(): void {
    this.pipStageOpen = !this.pipStageOpen;
    this.emit();
  }

  setPopoutGuideNotice(noticeZh: string | null): void {
    if (this.popoutGuideNoticeZh === noticeZh) return;
    this.popoutGuideNoticeZh = noticeZh;
    this.emit();
  }

  dismissAwaitingApproval(): void {
    if (this.awaitingApprovalNotice === null) return;
    this.awaitingApprovalNotice = null;
    this.emit();
  }

  dismissRecoveryOffer(jobId: string): void {
    const next = this.recoveryOffers.filter((item) => item.jobId !== jobId);
    if (next.length === this.recoveryOffers.length) return;
    this.recoveryOffers = next;
    this.emit();
  }

  async fetchStagePopoutInfo(): Promise<StagePopoutInfoPayload | null> {
    try {
      return (await this.transport.fetchPopoutInfo?.()) ?? null;
    } catch {
      return null;
    }
  }

  async retryDeadlockedJob(
    jobId: string,
    mode: 'downgrade' | 'same_tier' = 'downgrade',
  ): Promise<boolean> {
    const offer = this.recoveryOffers.find((item) => item.jobId === jobId);
    if (!offer) return false;
    const targetTier = mode === 'downgrade' ? offer.downgradedTier : offer.previousTier;
    // Never send offer.forbiddenSeed — always send offer.suggestedSeed (guaranteed != forbiddenSeed)
    const replacementSeed =
      offer.suggestedSeed !== offer.forbiddenSeed
        ? offer.suggestedSeed
        : Math.max(1, offer.forbiddenSeed + 7919);

    this.isSubmitting = true;
    this.emit();
    try {
      const result = await this.transport.retryDeadlockedJob?.({
        jobId,
        seed: replacementSeed,
        tier: targetTier,
        userApproved: true,
      });
      if (result?.ok && result.status === 'awaiting_user_approval') {
        this.flashStatus('当前处于「先审积木再跑」模式，请在画布确认新 Seed 与档位后再执行');
        return false;
      }
      if (result?.ok) {
        this.recoveryOffers = this.recoveryOffers.filter((item) => item.jobId !== jobId);
        if (result.job) {
          this.upsertJobRecord(result.job);
          this.setStageSelection({ jobId: result.job.jobId, galleryEntryId: null, imageIndex: 0 });
        }
        let nextWs = mode === 'downgrade'
          ? setWorkspaceHardwareTier(this.workspace, targetTier)
          : this.workspace;
        const samplerBlock = Object.values(nextWs.blocks).find(
          (b) => b.kind === 'sampler_single_pass',
        );
        if (samplerBlock) {
          nextWs = updateBlockParam(nextWs, samplerBlock.id, 'seed', replacementSeed);
        }
        if (nextWs !== this.workspace) {
          this.adoptAuthoritativeWorkspace(nextWs, { markSynced: false });
        }
        this.flashStatus(
          mode === 'downgrade'
            ? `已启用新 Seed #${replacementSeed} 并降档安全重试`
            : `已启用新 Seed #${replacementSeed} 原档安全重试`,
        );
        return true;
      }
      this.flashStatus(result?.error ?? '换新 Seed 重试未成功');
      return false;
    } catch {
      this.flashStatus('当前处于离线模式，无法联系 Host 执行重试');
      return false;
    } finally {
      this.isSubmitting = false;
      this.emit();
    }
  }

  async cancelJob(jobId: string): Promise<boolean> {
    try {
      const result = await this.transport.cancelJob?.(jobId);
      if (result?.ok && result.job) {
        this.upsertJobRecord(result.job);
        this.flashStatus(`已取消任务 ${jobId}`);
        this.emit();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  protected upsertJobRecord(updatedJob: QueueJobRecord): void {
    const idx = this.jobs.findIndex((j) => j.jobId === updatedJob.jobId);
    if (idx >= 0) {
      const prev = this.jobs[idx]!;
      const statusRank = (status: QueueJobRecord['status']): number => {
        switch (status) {
          case 'queued':
          case 'idle_queued':
            return 1;
          case 'submitting':
            return 2;
          case 'running':
            return 3;
          case 'succeeded':
          case 'failed':
          case 'cancelled':
          case 'deadlocked_terminated':
            return 4;
        }
      };
      const prevRank = statusRank(prev.status);
      const nextRank = statusRank(updatedJob.status);
      // Never allow an older HTTP submit response (`queued`/`submitting`) to overwrite a newer SSE terminal or running state
      if (nextRank < prevRank) {
        return;
      }
      if (prevRank === 4 && nextRank === 4 && prev.status !== updatedJob.status) {
        return;
      }
      const merged: QueueJobRecord = {
        ...updatedJob,
        progressStep:
          nextRank === prevRank
            ? Math.max(prev.progressStep, updatedJob.progressStep)
            : updatedJob.progressStep,
        ...(updatedJob.previewDataUrl === undefined && prev.previewDataUrl
          ? { previewDataUrl: prev.previewDataUrl }
          : {}),
      };
      const nextJobs = [...this.jobs];
      nextJobs[idx] = merged;
      this.jobs = nextJobs;
    } else {
      this.jobs = [updatedJob, ...this.jobs];
    }
  }

  async submitGenerate(targetQueue: 'normal' | 'idle' = 'normal'): Promise<void> {
    if (!this.compiled.ok) {
      this.flashStatus('存在硬件安全红线阻断，请先点击一键修复');
      this.emit();
      return;
    }
    this.isSubmitting = true;
    this.awaitingApprovalNotice = null;
    this.emit();
    try {
      const result = await this.transport.submitQueue?.({
        workspace: this.workspace,
        targetQueue,
        userApproved: true,
      });
      if (result?.ok) {
        if (result.job) {
          this.upsertJobRecord(result.job);
          this.setStageSelection({ jobId: result.job.jobId, galleryEntryId: null, imageIndex: 0 });
        }
        this.flashStatus(
          targetQueue === 'idle' ? '已加入「离开电脑 · 闲时队列」' : '已提交至串行生图队列 (concurrency=1)',
        );
      } else {
        this.flashStatus(result?.error ?? '提交未成功（本地预览模式未连接 Host）');
      }
    } catch {
      this.flashStatus('当前处于离线画布预览，连接 DSH Host 后即可实时出图');
    } finally {
      this.isSubmitting = false;
      this.emit();
    }
  }

  async purgeVramNow(): Promise<void> {
    try {
      const result = await this.transport.purgeVram?.();
      this.flashStatus(
        result?.ok ? '已发送 POST /free 释放显存与内存缓存' : '当前后端未运行（0MB 占用）',
      );
    } catch {
      this.flashStatus('当前后端未运行（0MB 占用）');
    }
    this.emit();
  }

  async toggleAwayIdleQueue(): Promise<void> {
    const nextAway = !this.idleState.awayModeEnabled;
    this.idleState = { ...this.idleState, awayModeEnabled: nextAway };
    this.emit();
    try {
      const result = await this.transport.updateIdlePolicy?.({ awayModeEnabled: nextAway });
      if (result?.ok && result.idleState) {
        this.idleState = { ...this.idleState, ...result.idleState };
      }
      this.flashStatus(nextAway ? '已开启「我离开电脑了 · 闲时队列」' : '已关闭闲时队列模式');
    } catch {
      // Keep optimistic toggle in preview mode
    }
    this.emit();
  }
}
