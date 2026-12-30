import type { ScratchWorkspaceAst, WildWorkflowSourceFormat } from '../../shared/index.js';

export type WorkflowInspectErrorCode =
  | 'E_WORKFLOW_EMPTY_INPUT'
  | 'E_WORKFLOW_NOT_PNG_OR_JSON'
  | 'E_WORKFLOW_STRIPPED_IMAGE_META'
  | 'E_WORKFLOW_PNG_NO_COMFY_META'
  | 'E_WORKFLOW_PNG_COMPRESSED_UNSUPPORTED'
  | 'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED'
  | 'E_WORKFLOW_INVALID_JSON'
  | 'E_WORKFLOW_FROZEN_DENOISE'
  | 'E_WORKFLOW_UNRECOGNIZED_SCHEMA';

export class WorkflowInspectError extends Error {
  readonly code: WorkflowInspectErrorCode;
  readonly httpStatus: number;

  constructor(code: WorkflowInspectErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'WorkflowInspectError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface InspectWildWorkflowOptions {
  readonly includeDecompileReview?: boolean;
  readonly decodeRecipe?: (json:string)=>{workspace:ScratchWorkspaceAst};
  readonly sourceFilename?: string;
  readonly installedCustomNodeIds?: readonly string[];
  readonly installedModels?: {
    readonly checkpoints?: readonly string[];
    readonly unetModels?: readonly string[];
    readonly clipModels?: readonly string[];
    readonly vaeModels?: readonly string[];
    readonly loras?: readonly string[];
    readonly controlnetModels?: readonly string[];
    readonly upscaleModels?: readonly string[];
  };
  /** Optional zlib inflate callback injected by Node host for compressed `zTXt`/`iTXt` chunks. */
  readonly inflateZlibBytes?: (compressed: Uint8Array, maxOutputBytes: number) => Uint8Array;
  /** R2-03: Cumulative byte ceiling across all decoded/inflated ComfyUI PNG metadata chunks. */
  readonly maxTotalDecodedBytes?: number;
  /** R2-03: Maximum total PNG chunks scanned in a file. */
  readonly maxTotalChunks?: number;
  /** R2-03: Maximum PNG text chunks (`tEXt`/`zTXt`/`iTXt`) allowed in a file. */
  readonly maxTextChunks?: number;
  /** R2-03: Maximum occurrences allowed per canonical metadata key. */
  readonly maxDuplicateKeyOccurrences?: number;
  readonly nowIso?: string;
}

export interface WorkflowReportContext {
  readonly inspectionId: string;
  readonly inspectedAt: string;
  readonly sourceFilename: string;
  readonly sourceFormat: WildWorkflowSourceFormat;
  readonly pngChunkSource: 'prompt_and_workflow' | 'prompt_only' | 'workflow_only' | undefined;
}
