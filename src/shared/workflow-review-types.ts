/** Opaque D17 review data. Deliberately not a Scratch workspace, Comfy graph, or executable BlockKind. */
export type WorkflowReviewSource = 'api_prompt' | 'litegraph' | 'native_workspace';
export type WorkflowReviewStatus = 'recognized' | 'partial' | 'opaque' | 'invalid_topology' | 'budget_exceeded';
export type WorkflowReviewReason =
  | 'unknown_class' | 'unsupported_shape' | 'blocked_dependency' | 'ambiguous' | 'cycle';
export type WorkflowReviewBlockKind =
  | 'model_illustrious_loader' | 'model_krea2_loader' | 'lora_stack_item' | 'prompt_positive' | 'prompt_negative'
  | 'latent_canvas_size' | 'sampler_single_pass' | 'vae_unified_codec' | 'image_output_stage';

export type WorkflowReviewScalarKey =
  | 'enabled' | 'strength' | 'weight' | 'opacity' | 'scale' | 'iterations' | 'start' | 'end';

export interface WorkflowReviewScalar {
  readonly key: WorkflowReviewScalarKey;
  readonly value: number | boolean;
}

export interface WorkflowReviewEdge {
  readonly from: number;
  readonly to: number;
  readonly outputSlot: number;
  readonly inputSlot: number;
}

export type WorkflowReviewAuxiliaryRole = 'vpredict_sampling' | 'external_vae' | 'preview_sink'
  | 'legacy_removed_lora' | 'legacy_collapsed_sampler';

export interface WorkflowReviewAuxiliaryNode {
  readonly node: number;
  readonly role: WorkflowReviewAuxiliaryRole;
}

export interface WorkflowReviewBlock {
  readonly node: number;
  readonly kind: WorkflowReviewBlockKind;
  readonly dependencies: readonly number[];
}

export interface WorkflowReviewOpaqueNode {
  readonly id: number;
  readonly reason: WorkflowReviewReason;
  readonly scalars: readonly WorkflowReviewScalar[];
}

export interface WorkflowReviewCapsule {
  readonly kind: 'passthrough_node_capsule';
  readonly id: number;
  readonly nodes: readonly WorkflowReviewOpaqueNode[];
  readonly edges: readonly WorkflowReviewEdge[];
  readonly boundaryEdges: readonly WorkflowReviewEdge[];
}

export interface WorkflowReviewSourceNode {
  readonly id: number;
  /** Present only for a bounded original integer ID; arbitrary identifier text never leaves intake. */
  readonly sourceId?: number;
  readonly activeNode?: number;
  readonly mode: 'active' | 'muted' | 'bypassed' | 'ui_only';
  readonly widgets: readonly { readonly position: number; readonly value: number | boolean }[];
}

export interface WorkflowReviewProvenance {
  readonly selected: WorkflowReviewSource;
  readonly container: 'json' | 'png';
  readonly detail: 'projected' | 'redacted' | 'unavailable' | 'not_applicable';
  readonly otherPngView: 'not_present' | 'not_examined';
  readonly omittedScalarValues: number;
  readonly omittedSourceNodes: number;
  readonly omittedSourceLinks: number;
  readonly sourceTopology: {
    readonly scope: 'litegraph_pre_normalization';
    readonly nodes: readonly WorkflowReviewSourceNode[];
    readonly edges: readonly WorkflowReviewEdge[];
  } | null;
}

export interface WorkflowDecompileReview {
  readonly schemaVersion: 1;
  readonly execution: 'inert';
  readonly gateMode: 'review_first';
  readonly scope: 'normalized_active_graph';
  readonly status: WorkflowReviewStatus;
  readonly hasOpaqueOutputDependency: boolean;
  readonly counts: {
    readonly nodes: number;
    readonly edges: number;
    readonly recognizedBlocks: number;
    readonly unverifiedNodes: number;
    readonly danglingLinks: number;
    readonly unresolvedNodes: number;
  };
  readonly provenance: WorkflowReviewProvenance;
  readonly blocks: readonly WorkflowReviewBlock[];
  readonly auxiliaryNodes: readonly WorkflowReviewAuxiliaryNode[];
  readonly capsules: readonly WorkflowReviewCapsule[];
}
