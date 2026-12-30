import { resolveHardwareTierId } from '../../compiler/index.js';
import {
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  SCRATCH_SVG_GEOMETRY,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type CustomStylePresetRecord,
  type ExecutionGateMode,
  type HardwareTierId,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import {
  addDetachedDraftBlock,
  applyWorkspaceQuickPreset,
  autoFixGuardrailDiagnostics,
  bindPortConnection,
  detachBlockToDraft,
  insertBlockAfter,
  isWorkspaceSmartCompact,
  moveBlockAfter,
  removeBlockFromWorkspace,
  setSmartCompactWorkspace,
  setWorkspaceGateMode,
  setWorkspaceHardwareTier,
  toggleBlockCollapsed,
  toggleBlockDisabled,
  updateBlockParam,
  type AstMutationResult,
  type CreateBlockOptions,
} from './workspace-ops.js';
import { writeLearningModePreference } from './studio-defaults.js';
import { StageQueueStore } from './stage-queue-store.js';

export abstract class WorkspaceStore extends StageQueueStore {
  applyQuickPreset(presetId: QuickStylePresetId): void {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const presetMeta = QUICK_STYLE_PRESETS[presetId];
    const cleanLabel = presetMeta.labelZh
      .replace(/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?\s*/u, '')
      .trim();
    const shouldShowUndoToast = this.dirtyFromPreset || this.past.length > 0;
    const nextAst = applyWorkspaceQuickPreset(this.workspace, presetId);
    this.selectedBlockId = 'prompt_pos_1';
    this.commitWorkspace(nextAst, `切换预设：${cleanLabel}`, {
      syncHost: false,
      markDirty: false,
      focusPromptBlockId: 'prompt_pos_1',
      highlightBlockIds: ['hat_1', 'model_1', 'prompt_pos_1', 'vae_1'],
      ...(shouldShowUndoToast
        ? {
            showUndoToastMessage: `已展开「${cleanLabel}」，原画布已保留至撤销栈`,
          }
        : {}),
    });
    this.lastSyncedUpdatedAt = nextAst.updatedAt;
    const presetBaseRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.hostWorkspaceRevision > 0
          ? this.hostWorkspaceRevision
          : undefined;
    const localVerAtPreset = this.localWorkspaceVersion;
    if (this.transport.applyPreset) {
      this.pendingWorkspaceSyncCount += 1;
      void Promise.resolve(
        this.transport.applyPreset(
          presetId,
          presetMeta.defaultTier,
          presetBaseRev !== undefined ? { baseRevision: presetBaseRev } : undefined,
        ),
      )
        .then((res) => {
          if (!res || typeof res !== 'object') return;
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : 0;
          if (res.workspace && resRev > 0) {
            this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
          } else if (resRev > 0) {
            this.recordHostRevision(resRev);
          }
          if (res.ok === false && res.status === 409 && res.workspace) {
            // Stale preset conflicted with a newer Host revision/gate (e.g. review_first):
            // W3R-10 / W3R-08: Adopt through unified handler so LoRA auto-arch trending & localWorkspaceVersion sync!
            const bestPair =
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > resRev
                ? this.latestAuthoritativeHostSnapshot
                : { workspace: res.workspace, revision: resRev || undefined };
            this.adoptAuthoritativeWorkspace(bestPair.workspace, {
              workspaceRevision: bestPair.revision,
            });
            this.emit();
          } else if (res.ok !== false && res.workspace) {
            if (
              this.latestAuthoritativeHostSnapshot &&
              resRev > 0 &&
              this.latestAuthoritativeHostSnapshot.revision > resRev &&
              this.localWorkspaceVersion === localVerAtPreset
            ) {
              this.adoptAuthoritativeWorkspace(this.latestAuthoritativeHostSnapshot.workspace, {
                workspaceRevision: this.latestAuthoritativeHostSnapshot.revision,
              });
              this.emit();
            } else if (this.localWorkspaceVersion === localVerAtPreset) {
              this.syncedBaselineWorkspace = res.workspace;
              if (resRev > 0) this.syncedBaselineRevision = resRev;
              this.lastSyncedUserEditSeq = this.localUserEditSeq;
              this.pendingEditBaseRevision = null;
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
          this.flushDeferredRecoveryAfterSyncSettles(this.localWorkspaceVersion !== localVerAtPreset);
        });
    }
  }

  applyCustomPreset(presetId: string): boolean {
    const record = this.customPresets.find((item) => item.presetId === presetId);
    if (!record) return false;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }

    const safeGate: ExecutionGateMode = this.workspace.gateMode;
    const rootId = record.workspace.rootHatId;
    const rootBlock = record.workspace.blocks[rootId];
    const blocks: Record<string, ScratchBlockNode> = { ...record.workspace.blocks };
    if (rootBlock) {
      blocks[rootId] = {
        ...rootBlock,
        params: {
          ...rootBlock.params,
          presetId: record.presetId,
          gateMode: safeGate,
        },
      };
    }
    const nextAst: ScratchWorkspaceAst = {
      ...record.workspace,
      workspaceId: this.workspace.workspaceId,
      title: record.labelZh,
      gateMode: safeGate,
      blocks,
      updatedAt: new Date().toISOString(),
    };
    const shouldShowUndoToast = this.dirtyFromPreset || this.past.length > 0;
    const highlightIds = [rootId, 'model_1', 'prompt_pos_1', 'vae_1'].filter((id) =>
      Boolean(nextAst.blocks[id]),
    );
    this.selectedBlockId = nextAst.blocks.prompt_pos_1 ? 'prompt_pos_1' : rootId;
    this.commitWorkspace(nextAst, `切换自定义模板：${record.labelZh}`, {
      syncHost: false,
      markDirty: false,
      focusPromptBlockId: nextAst.blocks.prompt_pos_1 ? 'prompt_pos_1' : null,
      highlightBlockIds: highlightIds,
      ...(shouldShowUndoToast
        ? {
            showUndoToastMessage: `已展开自定义模板「${record.labelZh}」，原画布已保留至撤销栈`,
          }
        : {}),
    });
    this.lastSyncedUpdatedAt = nextAst.updatedAt;
    const customPresetBaseRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.hostWorkspaceRevision > 0
          ? this.hostWorkspaceRevision
          : undefined;
    const localVerAtCustomPreset = this.localWorkspaceVersion;
    if (this.transport.applyPreset) {
      this.pendingWorkspaceSyncCount += 1;
      void Promise.resolve(
        this.transport.applyPreset(
          record.presetId,
          undefined,
          customPresetBaseRev !== undefined ? { baseRevision: customPresetBaseRev } : undefined,
        ),
      )
        .then((res) => {
          if (!res || typeof res !== 'object') return;
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : 0;
          if (res.workspace && resRev > 0) {
            this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
          } else if (resRev > 0) {
            this.recordHostRevision(resRev);
          }
          if (res.ok === false && res.status === 409 && res.workspace) {
            // W3R-10 / W3R-08: Route custom preset 409 fallback through unified authoritative adopt!
            const bestPair =
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > resRev
                ? this.latestAuthoritativeHostSnapshot
                : { workspace: res.workspace, revision: resRev || undefined };
            this.adoptAuthoritativeWorkspace(bestPair.workspace, {
              workspaceRevision: bestPair.revision,
            });
            this.emit();
          } else if (res.ok !== false && res.workspace) {
            if (
              this.latestAuthoritativeHostSnapshot &&
              resRev > 0 &&
              this.latestAuthoritativeHostSnapshot.revision > resRev &&
              this.localWorkspaceVersion === localVerAtCustomPreset
            ) {
              this.adoptAuthoritativeWorkspace(this.latestAuthoritativeHostSnapshot.workspace, {
                workspaceRevision: this.latestAuthoritativeHostSnapshot.revision,
              });
              this.emit();
            } else if (this.localWorkspaceVersion === localVerAtCustomPreset) {
              this.syncedBaselineWorkspace = res.workspace;
              if (resRev > 0) this.syncedBaselineRevision = resRev;
              this.lastSyncedUserEditSeq = this.localUserEditSeq;
              this.pendingEditBaseRevision = null;
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
          this.flushDeferredRecoveryAfterSyncSettles(
            this.localWorkspaceVersion !== localVerAtCustomPreset,
          );
        });
    }
    return true;
  }

  async saveCurrentAsCustomPreset(params: {
    readonly labelZh: string;
    readonly summaryZh?: string;
    readonly presetId?: string;
  }): Promise<{ readonly ok: boolean; readonly preset?: CustomStylePresetRecord; readonly error?: string }> {
    const labelZh = params.labelZh.trim().slice(0, 48);
    if (!labelZh) {
      return { ok: false, error: '请输入自定义模板名称' };
    }
    if (!this.compiled.ok) {
      return { ok: false, error: `当前画布存在红线或编译错误，请先修复后再存为模板` };
    }

    if (this.transport.saveCustomPreset) {
      try {
        const baseRevForSave =
          this.hostWorkspaceRevision > 0 ? this.hostWorkspaceRevision : undefined;
        const res = await this.transport.saveCustomPreset({
          workspace: this.workspace,
          labelZh,
          ...(params.summaryZh?.trim() ? { summaryZh: params.summaryZh.trim() } : {}),
          ...(params.presetId?.trim() ? { presetId: params.presetId.trim() } : {}),
          ...(baseRevForSave !== undefined ? { baseRevision: baseRevForSave } : {}),
        });
        if (!res.ok || !res.preset) {
          return { ok: false, error: res.error ?? '保存自定义模板失败' };
        }
        if (Array.isArray(res.customPresets)) {
          this.customPresets = res.customPresets;
        } else {
          const idx = this.customPresets.findIndex((p) => p.presetId === res.preset!.presetId);
          this.customPresets =
            idx >= 0
              ? this.customPresets.map((p, i) => (i === idx ? res.preset! : p))
              : [...this.customPresets, res.preset];
        }
        if (res.workspace && !res.workspaceStampSkipped) {
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: res.workspaceRevision,
          });
        } else {
          this.recordHostRevision(res.workspaceRevision);
        }
        this.dirtyFromPreset = false;
        this.flashStatus(
          `已${res.created === false ? '更新' : '保存'}自定义模板「${res.preset.labelZh}」`,
        );
        this.emit();
        return { ok: true, preset: res.preset };
      } catch {
        return { ok: false, error: '保存自定义模板请求异常' };
      }
    }

    // Offline / in-memory fallback (unit tests without HTTP host)
    const rawArch = inferWorkspaceChainArch(this.workspace);
    const arch: Exclude<ModelArch, 'universal'> =
      this.compiled.arch === 'flux' ? 'flux' : rawArch === 'illustrious' || this.compiled.arch === 'illustrious' ? 'illustrious' : 'krea2';
    const defaultTier = resolveHardwareTierId(
      this.workspace.blocks[this.workspace.rootHatId]?.params.tier,
      'balanced_864p',
    );
    const loraNames = Object.values(this.workspace.blocks)
      .filter((b) => b.kind === 'lora_stack_item' && !b.disabled)
      .map((b) => String(b.params.loraName ?? '').trim())
      .filter(Boolean);
    const existing = this.customPresets.find(
      (p) =>
        (params.presetId && p.presetId === params.presetId) ||
        p.labelZh.toLowerCase() === labelZh.toLowerCase(),
    );
    const targetId = existing?.presetId ?? `custom_${Date.now().toString(36)}`;
    const nowIso = new Date().toISOString();
    const tierDefaults =
      arch === 'illustrious'
        ? HARDWARE_TIER_PRESETS[defaultTier].illustrious
        : HARDWARE_TIER_PRESETS[defaultTier].krea2;
    const summaryZh =
      params.summaryZh?.trim() ||
      `${arch === 'krea2' ? 'Krea 2' : 'Illustrious'} · ${tierDefaults.width}×${tierDefaults.height} · ${tierDefaults.steps} 步`;
    const rootHat = this.workspace.blocks[this.workspace.rootHatId];
    const stampedWs: ScratchWorkspaceAst = rootHat
      ? {
          ...this.workspace,
          title: labelZh,
          blocks: {
            ...this.workspace.blocks,
            [this.workspace.rootHatId]: {
              ...rootHat,
              params: {
                ...rootHat.params,
                presetId: targetId,
              },
            },
          },
          updatedAt: nowIso,
        }
      : this.workspace;
    const record: CustomStylePresetRecord = {
      presetId: targetId,
      labelZh,
      summaryZh,
      arch,
      defaultTier,
      loraNames,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      workspace: {
        ...stampedWs,
        gateMode: 'review_first',
      },
    };
    this.customPresets = existing
      ? this.customPresets.map((p) => (p.presetId === targetId ? record : p))
      : [...this.customPresets, record];
    this.adoptAuthoritativeWorkspace(stampedWs, { markSynced: false });
    this.dirtyFromPreset = false;
    this.flashStatus(`已保存自定义模板「${labelZh}」`);
    this.emit();
    return { ok: true, preset: record };
  }

  async deleteCustomPreset(presetId: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const target = presetId.trim();
    if (!target) return { ok: false, error: '未指定要删除的模板 ID' };
    if (this.transport.deleteCustomPreset) {
      try {
        const res = await this.transport.deleteCustomPreset(target);
        if (!res.ok) {
          return { ok: false, error: res.error ?? '删除自定义模板失败' };
        }
        this.customPresets = Array.isArray(res.customPresets)
          ? res.customPresets
          : this.customPresets.filter((p) => p.presetId !== target);
        if (res.workspace) {
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: res.workspaceRevision,
          });
        } else {
          this.recordHostRevision(res.workspaceRevision);
        }
        this.flashStatus('已删除自定义模板');
        this.emit();
        return { ok: true };
      } catch {
        return { ok: false, error: '删除自定义模板请求异常' };
      }
    }
    this.customPresets = this.customPresets.filter((p) => p.presetId !== target);
    this.flashStatus('已删除自定义模板');
    this.emit();
    return { ok: true };
  }

  setHardwareTier(tier: HardwareTierId): void {
    const nextAst = setWorkspaceHardwareTier(this.workspace, tier);
    this.commitWorkspace(nextAst, `切换硬件安全档位：${tier}`, {
      markDirty: true,
      highlightBlockIds: ['hat_1', 'latent_1'],
    });
  }

  setGateMode(mode: ExecutionGateMode): void {
    if (mode === 'auto_run' && this.storyboard?.tabs.some(t => t.importReview === 'cspack' &&
        (t.tabId === this.storyboard?.activeTabId || t.workspace.workspaceId === this.workspace.workspaceId))) {
      this.flashStatus('配方包分镜固定先审后跑，请手动确认每次生成。');
      this.emit();
      return;
    }
    if (this.workspace.gateMode === mode) return;
    const nextAst = setWorkspaceGateMode(this.workspace, mode);
    this.commitWorkspace(
      nextAst,
      mode === 'auto_run' ? '切换为自动直出模式' : '切换为先审积木再跑模式',
      { markDirty: true },
    );
  }

  /* ------------------------------------------------------------------------ */
  /* v0.2.3 Wave 2B: 萌新学习模式                                              */
  /* ------------------------------------------------------------------------ */

  setLearningTier(tier: import('../../shared/types.js').LearningTier) {
    if (tier !== 'pro_compact') this.lastTier = tier;
    if (this.learningMode === (tier !== 'pro_compact')) this.emit();
    else this.setLearningMode(tier !== 'pro_compact');
  }

  applyLesson(next: ScratchWorkspaceAst, label: string) {
    this.commitWorkspace(setWorkspaceGateMode(next,'review_first'),label,{
      markDirty:true, showUndoToastMessage:label,
    });
  }

  cloneSelected(id = this.selectedBlockId) {
    const block = id && this.workspace.blocks[id];
    if (!block) return this.notifyStatus('请先选择积木');
    const options = {arch:block.arch, params:block.params, collapsed:block.collapsed};
    if (this.workspace.detachedRootIds.includes(block.id)) this.addDetachedBlock(block.kind,options);
    else if (block.kind === 'lora_stack_item' || block.kind === 'image_pixel_upscale')
      this.addBlockAfter(block.kind,block.id,options);
    else this.notifyStatus('此积木在单链中只需一份，可复制整个分镜');
  }

  setLearningMode(on: boolean): void {
    if (this.learningMode === on) return;
    this.learningMode = on;
    writeLearningModePreference(on);
    this.flashStatus(
      on
        ? this.lastTier === 'advanced_bilingual' ? '已开启进阶双语节点透视镜' : '已开启萌新学习模式：积木会用大白话介绍自己，点「?」看小百科'
        : '已关闭萌新学习模式，恢复精简界面',
    );
    this.emit();
  }

  toggleLearningMode(): void {
    this.setLearningMode(!this.learningMode);
  }

  updateBlockParam(blockId: string, key: string, value: BlockParamValue): void {
    const nextAst = updateBlockParam(this.workspace, blockId, key, value);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, `修改积木参数 (${key})`, { markDirty: true });
  }

  toggleBlockCollapsed(blockId: string): void {
    const nextAst = toggleBlockCollapsed(this.workspace, blockId);
    this.commitWorkspace(nextAst, '折叠/展开积木', { markDirty: false });
  }

  toggleSmartCompactView(): void {
    const currentlyCompact = isWorkspaceSmartCompact(this.workspace);
    const errorIds = new Set(
      this.compiled.diagnostics
        .filter((d) => d.severity === 'BLOCK' && d.blockId)
        .map((d) => d.blockId!),
    );
    const nextAst = setSmartCompactWorkspace(this.workspace, !currentlyCompact, errorIds);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(
      nextAst,
      !currentlyCompact ? '切换至精简创作视图' : '展开全部积木详情',
      { markDirty: false },
    );
  }

  toggleBlockDisabled(blockId: string): void {
    const nextAst = toggleBlockDisabled(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, '切换积木启用状态', { markDirty: true });
  }

  addBlockAfter(
    kind: BlockKind,
    afterBlockId: string,
    options?: CreateBlockOptions,
  ): AstMutationResult {
    const result = insertBlockAfter(this.workspace, kind, afterBlockId, options);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId: afterBlockId,
        check: result.check,
      });
      return result;
    }
    this.selectedBlockId = result.blockId ?? null;
    this.commitWorkspace(result.ast, `拼接积木：${kind}`, {
      markDirty: true,
      ...(result.blockId ? { highlightBlockIds: [result.blockId] } : {}),
    });
    return result;
  }

  addDetachedBlock(kind: BlockKind, options?: CreateBlockOptions): string {
    const { ast, blockId } = addDetachedDraftBlock(this.workspace, kind, options);
    this.selectedBlockId = blockId;
    this.commitWorkspace(ast, `添加草稿积木：${kind}`, {
      markDirty: true,
      highlightBlockIds: [blockId],
    });
    return blockId;
  }

  moveBlockAfter(blockId: string, afterBlockId: string): AstMutationResult {
    const result = moveBlockAfter(this.workspace, blockId, afterBlockId);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId: afterBlockId,
        shakingBlockId: blockId,
        check: result.check,
      });
      return result;
    }
    this.selectedBlockId = blockId;
    this.commitWorkspace(result.ast, '磁吸重排积木顺序', {
      markDirty: true,
      highlightBlockIds: [blockId],
    });
    return result;
  }

  bindPort(
    sourceBlockId: string,
    targetBlockId: string,
    targetPortId: string,
  ): AstMutationResult {
    const result = bindPortConnection(this.workspace, sourceBlockId, targetBlockId, targetPortId);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId,
        targetPortId,
        shakingBlockId: sourceBlockId,
        check: result.check,
      });
      return result;
    }
    this.commitWorkspace(result.ast, `磁吸槽口连接 (${targetPortId})`, {
      markDirty: true,
      highlightBlockIds: [targetBlockId],
    });
    return result;
  }

  detachBlock(blockId: string): void {
    const nextAst = detachBlockToDraft(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, '移出积木至游离草稿区', { markDirty: true });
  }

  removeBlock(blockId: string): void {
    const nextAst = removeBlockFromWorkspace(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    if (this.selectedBlockId === blockId) {
      this.selectedBlockId = nextAst.rootHatId;
    }
    this.commitWorkspace(nextAst, '删除积木', { markDirty: true });
  }

  fixGuardrails(): void {
    const nextAst = autoFixGuardrailDiagnostics(this.workspace, this.compiled.diagnostics);
    this.commitWorkspace(nextAst, '一键修复 RX 9070 XT 硬件红线', {
      markDirty: true,
      highlightBlockIds: ['vae_1', 'sampler_1'],
    });
    if (this.compiled.ok) {
      this.flashStatus('已自动修复硬件安全红线，当前工作流可安全运行');
    } else {
      const remaining = this.compiled.diagnostics.find((d) => d.severity === 'BLOCK');
      this.flashStatus(
        remaining
          ? `已处理可自动修复项，仍有需手动处理的阻断项：${remaining.messageZh}`
          : '仍有需手动处理的阻断项，请检查标红积木',
      );
    }
    this.emit();
  }

  selectBlock(blockId: string | null): void {
    if (this.selectedBlockId === blockId) return;
    this.selectedBlockId = blockId;
    this.emit();
  }

  clearFocusPrompt(): void {
    if (this.focusPromptBlockId === null) return;
    this.focusPromptBlockId = null;
    this.emit();
  }

  setZoom(nextZoom: number): void {
    const clamped = Math.min(
      SCRATCH_SVG_GEOMETRY.maxScale,
      Math.max(SCRATCH_SVG_GEOMETRY.minScale, Math.round(nextZoom * 100) / 100),
    );
    if (clamped === this.zoom) return;
    this.zoom = clamped;
    this.emit();
  }

  setPaletteCategory(category: BlockModuleCategory | 'all'): void {
    if (this.paletteCategory === category) return;
    this.paletteCategory = category;
    this.emit();
  }
}
