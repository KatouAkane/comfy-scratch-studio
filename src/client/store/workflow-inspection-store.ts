import { canApplySanitizedWorkflow, inspectAndSanitizeWildWorkflow } from '../../compiler/index.js';
import { type WorkflowInspectionReport } from '../../shared/index.js';
import {
  makeWorkflowDoctorUpload,
  workflowDoctorTextFits,
  WORKFLOW_DOCTOR_SOURCE_TTL_MS,
  type WorkflowDoctorInput,
  type WorkflowDoctorUpload,
} from './workflow-doctor-source.js';
import { CreativeStore } from './creative-store.js';

interface WorkflowDoctorOrigin {
  readonly epoch: number;
  readonly source: WorkflowDoctorUpload | null;
  readonly report: WorkflowInspectionReport;
  readonly expiresAt: number;
}
export class WorkflowInspectionStore extends CreativeStore {
  private workflowDoctorOrigin: WorkflowDoctorOrigin | null = null;
  private workflowDoctorOriginTimer: ReturnType<typeof setTimeout> | null = null;
  private workflowDoctorEpoch = 0;
  protected workflowDoctorApplying = false;
  protected workflowDoctorDisposed = false;

  /* ------------------------------------------------------------------------ */
  /* T013: Wild .png / .json Workflow Doctor & Redline Sanitizer Actions      */
  /* ------------------------------------------------------------------------ */

  get isApplyingInspectedWorkflow(): boolean { return this.workflowDoctorApplying; }

  private clearWorkflowDoctorOrigin(): void {
    this.workflowDoctorOrigin = null;
    if (this.workflowDoctorOriginTimer !== null) clearTimeout(this.workflowDoctorOriginTimer);
    this.workflowDoctorOriginTimer = null;
  }

  protected invalidateWorkflowDoctorIntake(): number {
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
}
