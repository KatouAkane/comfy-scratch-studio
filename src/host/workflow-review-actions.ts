import type { WorkflowDecompileReview, WorkflowInspectionReport } from '../shared/index.js';

/** An existing inspector operation. Neither action can apply or submit anything. */
export const WORKFLOW_REVIEW_ACTIONS = ['decompile_to_blocks', 'inspect_capsule_nodes'] as const;
export type WorkflowReviewAction = (typeof WORKFLOW_REVIEW_ACTIONS)[number];

export function readWorkflowReviewAction(value: unknown): WorkflowReviewAction | undefined {
  return value === 'decompile_to_blocks' || value === 'inspect_capsule_nodes' ? value : undefined;
}

/** Fail closed without a bounded source review before compiling/applying its projection. */
export function workflowSourceCanApply(report: WorkflowInspectionReport): boolean {
  const review = report.decompileReview;
  if (!review) return false;
  if (review.provenance.selected === 'native_workspace') return true;
  return !review.hasOpaqueOutputDependency &&
    review.status !== 'invalid_topology' && review.status !== 'budget_exceeded';
}

/** Do not include the old inspection report or any runnable graph in a review response. */
export function readWorkflowPublicReview(report: WorkflowInspectionReport): WorkflowDecompileReview | null {
  return report.decompileReview ?? null;
}

export const WORKFLOW_REVIEW_ERROR_ZH = '无法完成只读工作流审查。请检查文件格式和大小。';
export const WORKFLOW_REVIEW_APPLY_BLOCKED_ZH =
  '安全拦截：外部工作流输出存在未验证依赖或无法完整审查，原画布未修改。';
