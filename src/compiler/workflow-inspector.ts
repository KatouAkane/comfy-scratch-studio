import { creativeNodes, frozenDenoiseNode, FROZEN_DENOISE_REASON } from '../shared/creative-nodes.js';
import { isVideo, videoDiagnostics, videoLimits } from './motion.js';
import { safeWeight } from './creative-guards.js';
import {
  BLOCK_CATALOG,
  buildPresetWorkspaceAst,
  KREA2_LOCKED_CFG,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type BlockParamValue,
  type ComfyNodeSpec,
  type ComfyPromptGraph,
  type CompileDiagnostic,
  type CompileOutput,
  type CuratedCustomNodeId,
  type HardwareTierId,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type WildWorkflowSourceFormat,
  type WorkflowExtractedLoraRef,
  type WorkflowHealthFinding,
  type WorkflowInspectionReport,
} from '../shared/index.js';
import { compileWorkspaceAst } from './compile.js';
import { normalizeDeterministicSeed, resolveArchSamplingDefaults, resolveHardwareTierId } from './presets.js';

export interface WorkflowApplyDecision {
  readonly allowed: boolean;
  readonly remainingBlocks: readonly CompileDiagnostic[];
  readonly reasonZh: string;
}

/**
 * R2-21: Shared gate used by both HTTP `/api/workflow/inspect?apply=true` and
 * Agent Tool `comfy_workflow_import(action='apply_sanitized')`.
 * Application is allowed ONLY when final compilation succeeded with ZERO remaining `BLOCK` diagnostics.
 */
export function canApplySanitizedWorkflow(
  report: WorkflowInspectionReport,
  recompiled?: CompileOutput | null,
): WorkflowApplyDecision {
  const reportBlocks = report.compileDiagnostics.filter((d) => d.severity === 'BLOCK');
  const recompiledBlocks = recompiled
    ? recompiled.diagnostics.filter((d) => d.severity === 'BLOCK')
    : [];
  const remainingBlocks = recompiled ? recompiledBlocks : reportBlocks;
  const allowed =
    report.compileVerifiedOk === true &&
    reportBlocks.length === 0 &&
    (recompiled ? recompiled.ok === true && recompiledBlocks.length === 0 : true);

  if (allowed) {
    return {
      allowed: true,
      remainingBlocks: [],
      reasonZh: '最终编译校验通过，允许导入至积木画布。',
    };
  }

  const firstSummary = remainingBlocks[0]?.messageZh ?? '工作流存在未解决的编译阻断红线';
  return {
    allowed: false,
    remainingBlocks: remainingBlocks.length > 0 ? remainingBlocks : reportBlocks,
    reasonZh: `安全拦截：工作流清洗后仍有 ${Math.max(1, remainingBlocks.length || reportBlocks.length)} 项未解决的 BLOCK 冲突，已保留原画布未替换（${firstSummary}）。`,
  };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_COMPRESSED_TEXT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PNG_TOTAL_CHUNKS = 4096;
const DEFAULT_MAX_PNG_TEXT_CHUNKS = 64;
const DEFAULT_MAX_PNG_DUPLICATE_KEY_OCCURRENCES = 1;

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

export interface ExtractPngMetadataOptions {
  readonly inflateZlibBytes?: (compressed: Uint8Array, maxBytes: number) => Uint8Array;
  readonly maxTotalDecodedBytes?: number;
  readonly maxTotalChunks?: number;
  readonly maxTextChunks?: number;
  readonly maxDuplicateKeyOccurrences?: number;
}

export interface ExtractedPngComfyMeta {
  readonly textMap: Readonly<Record<string, string>>;
  readonly scratchAstRaw?: string;
  readonly promptRaw?: string;
  readonly workflowRaw?: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function findZeroByte(bytes: Uint8Array, start = 0): number {
  for (let i = start; i < bytes.length; i += 1) {
    if (bytes[i] === 0) return i;
  }
  return -1;
}

/**
 * Pure browser-and-Node binary PNG chunk scanner extracting ComfyUI `prompt` & `workflow`
 * metadata across `tEXt`, `iTXt`, and `zTXt` chunks without leaking `node:*` imports into client bundles.
 */
export function extractComfyMetadataFromPng(
  bytes: Uint8Array,
  options?: ExtractPngMetadataOptions,
): ExtractedPngComfyMeta {
  if (bytes.length < 24) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_NOT_PNG_OR_JSON',
      415,
      '文件内容过短，不是有效的 PNG 原图或 JSON 工作流。',
    );
  }

  // Friendly guidance when user drops a social-media re-encoded JPEG or WebP
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_STRIPPED_IMAGE_META',
      422,
      '检测到 JPEG 格式图片：社交软件转存成 JPG 时会自动剥离 ComfyUI 节点元数据，请拖入未压缩的原始 .png 成图或 .json 工作流文件。',
    );
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_STRIPPED_IMAGE_META',
      422,
      '检测到 WebP 格式图片：该图片未保留 ComfyUI PNG 文本块，请使用原始 .png 成图或 .json 工作流文件。',
    );
  }

  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_NOT_PNG_OR_JSON',
        415,
        '文件既不是合法的 PNG 图片，也不是可解析的 JSON 工作流（已拦截未知或伪装文件）。',
      );
    }
  }

  const maxTotalDecodedBytes = Math.max(
    1,
    options?.maxTotalDecodedBytes ?? MAX_COMPRESSED_TEXT_BYTES,
  );
  const maxTotalChunks = Math.max(1, options?.maxTotalChunks ?? DEFAULT_MAX_PNG_TOTAL_CHUNKS);
  const maxTextChunks = Math.max(1, options?.maxTextChunks ?? DEFAULT_MAX_PNG_TEXT_CHUNKS);
  const maxDuplicateKeyOccurrences = Math.max(
    1,
    options?.maxDuplicateKeyOccurrences ?? DEFAULT_MAX_PNG_DUPLICATE_KEY_OCCURRENCES,
  );

  const resolveNeededKey = (rawKey: string): 'prompt' | 'workflow' | 'comfy_scratch_ast' | null => {
    if (rawKey === 'comfy_scratch_ast') return rawKey;
    if (rawKey === 'prompt' || rawKey === 'Prompt') return 'prompt';
    if (rawKey === 'workflow' || rawKey === 'Workflow') return 'workflow';
    return null;
  };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textMap: Record<string, string> = {};
  const seenKeyCounts: Record<'prompt' | 'workflow' | 'comfy_scratch_ast', number> = {
    prompt: 0, workflow: 0, comfy_scratch_ast: 0,
  };
  let totalDecodedBytes = 0;
  let totalChunkCount = 0;
  let textChunkCount = 0;
  let sawCompressedChunkWithoutInflater = false;
  let offset = 8;

  const consumeBudgetAndRecord = (
    canonicalKey: 'prompt' | 'workflow' | 'comfy_scratch_ast',
    rawKey: string,
    mode: 'raw' | 'zlib',
    payload: Uint8Array,
  ): void => {
    seenKeyCounts[canonicalKey] += 1;
    if (seenKeyCounts[canonicalKey] > maxDuplicateKeyOccurrences) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：检测到重复键「${canonicalKey}」超过允许上限（${maxDuplicateKeyOccurrences} 次），已终止解析。`,
      );
    }

    const remainingBudget = maxTotalDecodedBytes - totalDecodedBytes;
    if (remainingBudget <= 0) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：整文件累计解压预算（${maxTotalDecodedBytes}B）已耗尽，已提前终止解析。`,
      );
    }

    let decodedBytes: Uint8Array;
    if (mode === 'raw') {
      if (payload.byteLength > remainingBudget) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：键「${canonicalKey}」明文长度（${payload.byteLength}B）超过剩余整文件预算（${remainingBudget}B）。`,
        );
      }
      decodedBytes = payload;
    } else {
      if (!options?.inflateZlibBytes) {
        sawCompressedChunkWithoutInflater = true;
        return;
      }
      try {
        decodedBytes = options.inflateZlibBytes(payload, remainingBudget);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
          throw new WorkflowInspectError(
            'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
            413,
            `PNG 元数据安全拦截：压缩块「${canonicalKey}」解压体积超出整文件剩余预算（${remainingBudget}B）。`,
          );
        }
        throw new WorkflowInspectError(
          'E_WORKFLOW_NOT_PNG_OR_JSON',
          422,
          `PNG 压缩元数据块「${canonicalKey}」解压失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (decodedBytes.byteLength > remainingBudget) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：压缩块「${canonicalKey}」返回长度（${decodedBytes.byteLength}B）超过整文件剩余预算（${remainingBudget}B）。`,
        );
      }
    }

    totalDecodedBytes += decodedBytes.byteLength;
    textMap[rawKey] = decodeUtf8(decodedBytes);
  };

  while (offset + 12 <= bytes.length) {
    totalChunkCount += 1;
    if (totalChunkCount > maxTotalChunks) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：总数据块数超过允许上限（${maxTotalChunks}）。`,
      );
    }

    const chunkLen = view.getUint32(offset, false);
    const typeCode = decodeLatin1(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > bytes.length) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_NOT_PNG_OR_JSON',
        422,
        `PNG 数据块「${typeCode}」边界截断，图片文件已损坏。`,
      );
    }

    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (typeCode === 'tEXt' || typeCode === 'zTXt' || typeCode === 'iTXt') {
      textChunkCount += 1;
      if (textChunkCount > maxTextChunks) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：文本元数据块数超过允许上限（${maxTextChunks}）。`,
        );
      }
    }

    if (typeCode === 'tEXt') {
      const nul = findZeroByte(chunkData, 0);
      if (nul > 0) {
        const key = decodeLatin1(chunkData.subarray(0, nul)).trim();
        const canonical = resolveNeededKey(key);
        if (canonical) {
          consumeBudgetAndRecord(canonical, key, 'raw', chunkData.subarray(nul + 1));
        }
      }
    } else if (typeCode === 'zTXt') {
      const nul = findZeroByte(chunkData, 0);
      if (nul > 0 && nul + 2 <= chunkData.length) {
        const key = decodeLatin1(chunkData.subarray(0, nul)).trim();
        const compMethod = chunkData[nul + 1];
        const compBody = chunkData.subarray(nul + 2);
        const canonical = resolveNeededKey(key);
        if (compMethod === 0 && canonical) {
          consumeBudgetAndRecord(canonical, key, 'zlib', compBody);
        }
      }
    } else if (typeCode === 'iTXt') {
      const nulKey = findZeroByte(chunkData, 0);
      if (nulKey > 0 && nulKey + 3 <= chunkData.length) {
        const key = decodeLatin1(chunkData.subarray(0, nulKey)).trim();
        const compFlag = chunkData[nulKey + 1];
        const compMethod = chunkData[nulKey + 2];
        const nulLang = findZeroByte(chunkData, nulKey + 3);
        if (nulLang >= 0) {
          const nulTrans = findZeroByte(chunkData, nulLang + 1);
          const canonical = resolveNeededKey(key);
          if (nulTrans >= 0 && canonical) {
            const payload = chunkData.subarray(nulTrans + 1);
            if (compFlag === 0) {
              consumeBudgetAndRecord(canonical, key, 'raw', payload);
            } else if (compFlag === 1 && compMethod === 0) {
              consumeBudgetAndRecord(canonical, key, 'zlib', payload);
            }
          }
        }
      }
    } else if (typeCode === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  const promptRaw = textMap.prompt ?? textMap.Prompt;
  const workflowRaw = textMap.workflow ?? textMap.Workflow;
  const scratchAstRaw = textMap.comfy_scratch_ast;
  if (!scratchAstRaw && !promptRaw && !workflowRaw) {
    if (sawCompressedChunkWithoutInflater) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_COMPRESSED_UNSUPPORTED',
        422,
        '该 PNG 使用了压缩元数据块（zTXt/iTXt），请通过工作台服务端体检接口解析。',
      );
    }
    throw new WorkflowInspectError(
      'E_WORKFLOW_PNG_NO_COMFY_META',
      422,
      '这张 PNG 图片里未发现 ComfyUI 工作流信息（可能经过微信/QQ/网页压缩清除），请换用带元数据的原图或导入 .json 文件。',
    );
  }

  return {
    textMap,
    ...(scratchAstRaw ? { scratchAstRaw } : {}),
    ...(promptRaw ? { promptRaw } : {}),
    ...(workflowRaw ? { workflowRaw } : {}),
  };
}

interface LiteGraphLinkEdge {
  readonly originId: string;
  readonly originSlot: number;
  readonly targetId: string;
  readonly targetSlot: number;
}

function parseLiteGraphLinks(rawLinks: unknown): Map<number, LiteGraphLinkEdge> {
  const linkMap = new Map<number, LiteGraphLinkEdge>();
  if (!Array.isArray(rawLinks)) return linkMap;
  for (const entry of rawLinks) {
    if (Array.isArray(entry) && entry.length >= 5) {
      const linkId = Number(entry[0]);
      const originId = String(entry[1]);
      const originSlot = Number(entry[2]) || 0;
      const targetId = String(entry[3]);
      const targetSlot = Number(entry[4]) || 0;
      if (Number.isFinite(linkId)) {
        linkMap.set(linkId, { originId, originSlot, targetId, targetSlot });
      }
    } else {
      const obj = asRecord(entry);
      if (obj && typeof obj.id === 'number') {
        linkMap.set(obj.id, {
          originId: String(obj.origin_id ?? ''),
          originSlot: Number(obj.origin_slot ?? 0) || 0,
          targetId: String(obj.target_id ?? ''),
          targetSlot: Number(obj.target_slot ?? 0) || 0,
        });
      }
    }
  }
  return linkMap;
}

function mapWidgetsForLiteGraphNode(classType: string, rawWidgets: unknown): Record<string, unknown> {
  if (rawWidgets && !Array.isArray(rawWidgets) && typeof rawWidgets === 'object') {
    return { ...(rawWidgets as Record<string, unknown>) };
  }
  const w = Array.isArray(rawWidgets) ? rawWidgets : [];
  if (Object.hasOwn(creativeNodes, classType)) {
    const widgets = creativeNodes[classType]!.inputs.split(' ').filter(x => /:(INT|FLOAT|BOOLEAN|STRING|COMBO)$/.test(x));
    return Object.fromEntries(widgets.map((field,i) => [field.split(':')[0],w[i]]));
  }
  switch (classType) {
    case 'CheckpointLoaderSimple':
      return { ckpt_name: w[0] ?? '' };
    case 'UNETLoader':
      return { unet_name: w[0] ?? '', weight_dtype: w[1] ?? 'default' };
    case 'UnetLoaderGGUF':
      return { unet_name: w[0] ?? '' };
    case 'CLIPLoader':
    case 'CLIPLoaderGGUF':
      return { clip_name: w[0] ?? '', type: w[1] ?? 'stable_diffusion' };
    case 'DualCLIPLoader':
    case 'DualCLIPLoaderGGUF':
      return { clip_name1: w[0] ?? '', clip_name2: w[1] ?? '', type: w[2] ?? 'flux' };
    case 'VAELoader':
      return { vae_name: w[0] ?? '' };
    case 'LoraLoader':
      return {
        lora_name: w[0] ?? '',
        strength_model: typeof w[1] === 'number' ? w[1] : 0.8,
        strength_clip: typeof w[2] === 'number' ? w[2] : 0.8,
      };
    case 'LoraLoaderModelOnly':
      return {
        lora_name: w[0] ?? '',
        strength_model: typeof w[1] === 'number' ? w[1] : 0.8,
        strength_clip: 0,
      };
    case 'CLIPTextEncode':
      return { text: typeof w[0] === 'string' ? w[0] : '' };
    case 'EmptyLatentImage':
    case 'EmptySD3LatentImage':
      return {
        width: typeof w[0] === 'number' ? w[0] : 1024,
        height: typeof w[1] === 'number' ? w[1] : 1024,
        batch_size: typeof w[2] === 'number' ? w[2] : 1,
      };
    case 'KSampler': {
      // ComfyUI UI LiteGraph inserts `control_after_generate` ("randomize"|"fixed"|...) at index 1!
      const hasControlWidget = typeof w[1] === 'string';
      const offset = hasControlWidget ? 1 : 0;
      return {
        seed: typeof w[0] === 'number' ? w[0] : 849201442,
        steps: typeof w[1 + offset] === 'number' ? w[1 + offset] : 20,
        cfg: typeof w[2 + offset] === 'number' ? w[2 + offset] : 7.0,
        sampler_name: typeof w[3 + offset] === 'string' ? w[3 + offset] : 'euler',
        scheduler: typeof w[4 + offset] === 'string' ? w[4 + offset] : 'normal',
        denoise: typeof w[5 + offset] === 'number' ? w[5 + offset] : 1.0,
      };
    }
    case 'KSamplerAdvanced': {
      // ["enable", noise_seed, "randomize", steps, cfg, sampler_name, scheduler, start, end, "disable"]
      const hasControlWidget = typeof w[2] === 'string';
      const offset = hasControlWidget ? 1 : 0;
      return {
        noise_seed: typeof w[1] === 'number' ? w[1] : 849201442,
        steps: typeof w[2 + offset] === 'number' ? w[2 + offset] : 20,
        cfg: typeof w[3 + offset] === 'number' ? w[3 + offset] : 7.0,
        sampler_name: typeof w[4 + offset] === 'string' ? w[4 + offset] : 'euler',
        scheduler: typeof w[5 + offset] === 'string' ? w[5 + offset] : 'normal',
      };
    }
    case 'VAEDecodeTiled':
      return {
        tile_size: typeof w[0] === 'number' ? w[0] : 512,
        overlap: typeof w[1] === 'number' ? w[1] : 64,
        ...(typeof w[2] === 'number' ? { temporal_size: w[2] } : {}),
        ...(typeof w[3] === 'number' ? { temporal_overlap: w[3] } : {}),
      };
    case 'LatentUpscale':
      return { upscale_method: w[0] ?? 'nearest-exact', width: w[1] ?? 1536, height: w[2] ?? 1536 };
    case 'LatentUpscaleBy':
    case 'ImageScaleBy':
      return { upscale_method: w[0] ?? 'lanczos', scale_by: typeof w[1] === 'number' ? w[1] : 1.5 };
    case 'UpscaleModelLoader':
      return { model_name: w[0] ?? '' };
    case 'ControlNetLoader':
      return { control_net_name: w[0] ?? '' };
    case 'ControlNetApplyAdvanced':
      return {
        strength: typeof w[0] === 'number' ? w[0] : 0.85,
        start_percent: typeof w[1] === 'number' ? w[1] : 0,
        end_percent: typeof w[2] === 'number' ? w[2] : 0.85,
      };
    case 'LoadImage':
      return { image: typeof w[0] === 'string' ? w[0] : '' };
    case 'SaveImage':
      return { filename_prefix: typeof w[0] === 'string' ? w[0] : 'ComfyScratch' };
    default:
      return {};
  }
}

/**
 * Converts a ComfyUI UI LiteGraph JSON (`{ nodes: [...], links: [...] }`) into a normalized
 * `ComfyPromptGraph`, skipping muted (`mode=2`) or bypassed (`mode=4`) UI nodes.
 */
export function convertLiteGraphToPromptGraph(uiWorkflow: Record<string, unknown>): ComfyPromptGraph {
  const rawNodes = Array.isArray(uiWorkflow.nodes) ? uiWorkflow.nodes : [];
  const linkMap = parseLiteGraphLinks(uiWorkflow.links);
  const bypassForward = new Map<string, [string, number]>();

  // Pre-pass: record bypassed (`mode=4`) first-linked-input pass-throughs
  for (const item of rawNodes) {
    const n = asRecord(item);
    if (!n) continue;
    const mode = Number(n.mode ?? 0);
    if (mode !== 4) continue;
    const nodeId = String(n.id ?? '');
    const inputsArr = Array.isArray(n.inputs) ? n.inputs : [];
    for (const inp of inputsArr) {
      const inpRec = asRecord(inp);
      const linkId = typeof inpRec?.link === 'number' ? inpRec.link : null;
      if (linkId !== null && linkMap.has(linkId)) {
        const edge = linkMap.get(linkId)!;
        bypassForward.set(nodeId, [edge.originId, edge.originSlot]);
        break;
      }
    }
  }

  const resolveUpstream = (originId: string, originSlot: number): [string, number] => {
    let curId = originId;
    let curSlot = originSlot;
    const seen = new Set<string>();
    while (bypassForward.has(curId) && !seen.has(curId)) {
      seen.add(curId);
      const next = bypassForward.get(curId)!;
      curId = next[0];
      curSlot = next[1];
    }
    return [curId, curSlot];
  };

  const graph: Record<string, ComfyNodeSpec> = {};
  const uiNoteTypes = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode']);

  for (const item of rawNodes) {
    const n = asRecord(item);
    if (!n) continue;
    const mode = Number(n.mode ?? 0);
    if (mode === 2 || mode === 4) continue; // Muted or Bypassed
    const classType = typeof n.type === 'string' ? n.type.trim() : '';
    const nodeId = String(n.id ?? '').trim();
    if (!classType || !nodeId || uiNoteTypes.has(classType)) continue;

    const inputs: Record<string, unknown> = mapWidgetsForLiteGraphNode(classType, n.widgets_values);
    const inputsArr = Array.isArray(n.inputs) ? n.inputs : [];
    for (const inp of inputsArr) {
      const inpRec = asRecord(inp);
      const name = typeof inpRec?.name === 'string' ? inpRec.name : '';
      const linkId = typeof inpRec?.link === 'number' ? inpRec.link : null;
      if (name && linkId !== null && linkMap.has(linkId)) {
        const edge = linkMap.get(linkId)!;
        const [upId, upSlot] = resolveUpstream(edge.originId, edge.originSlot);
        inputs[name] = [upId, upSlot];
      }
    }

    graph[nodeId] = { class_type: classType, inputs };
  }

  return graph;
}

function isScratchWorkspaceRecord(obj: Record<string, unknown>): boolean {
  return (
    obj.schemaVersion === 1 &&
    typeof obj.rootHatId === 'string' &&
    asRecord(obj.blocks) !== null
  );
}

function tryExtractApiPromptGraph(obj: Record<string, unknown>): ComfyPromptGraph | null {
  const candidate = asRecord(obj.prompt) ?? obj;
  const entries = Object.entries(candidate);
  if (entries.length === 0) return null;
  const out: Record<string, ComfyNodeSpec> = {};
  let validNodeCount = 0;
  for (const [key, val] of entries) {
    const rec = asRecord(val);
    if (!rec || typeof rec.class_type !== 'string') continue;
    const inputs = asRecord(rec.inputs) ?? {};
    out[key] = {
      class_type: rec.class_type.trim(),
      inputs: { ...inputs },
    };
    validNodeCount += 1;
  }
  return validNodeCount > 0 ? out : null;
}

const KNOWN_CORE_NODE_CLASSES = new Set<string>([
  ...Object.keys(creativeNodes), 'Note', 'IPAdapterUnifiedLoader', 'EmptyHunyuanLatentVideo',
  'CheckpointLoaderSimple',
  'UNETLoader',
  'UnetLoaderGGUF',
  'CLIPLoader',
  'CLIPLoaderGGUF',
  'DualCLIPLoader',
  'DualCLIPLoaderGGUF',
  'VAELoader',
  'LoraLoader',
  'LoraLoaderModelOnly',
  'CLIPTextEncode',
  'ConditioningZeroOut',
  'ConditioningCombine',
  'ConditioningSetArea',
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
  'VAEDecode',
  'VAEDecodeTiled',
  'VAEEncode',
  'VAEEncodeForInpaint',
  'SetLatentNoiseMask',
  'LatentUpscale',
  'LatentUpscaleBy',
  'ImageScale',
  'ImageScaleBy',
  'UpscaleModelLoader',
  'ImageUpscaleWithModel',
  'ControlNetLoader',
  'ControlNetApply',
  'ControlNetApplyAdvanced',
  'Canny',
  'DWPreprocessor',
  'DepthAnythingV2Preprocessor',
  'AnimeLineArtPreprocessor',
  'LoadImage',
  'LoadImageMask',
  'ImageCrop',
  'ImageCompositeMasked',
  'FaceDetailer',
  'UltralyticsDetectorProvider',
  'SaveImage',
  'PreviewImage',
]);

function mapDimensionsToTier(width: number, height: number): HardwareTierId {
  const pixels = width * height;
  if (pixels <= 1280 * 720 * 1.06) return 'safe_720p';
  if (pixels <= 1536 * 864 * 1.15) return 'balanced_864p';
  return 'high_1080p';
}

function clampSafeDimension(raw: number, fallback: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  const clamped = Math.max(512, Math.min(1920, Math.round(raw / 8) * 8));
  return clamped;
}

function followPromptTextUpstream(
  graph: ComfyPromptGraph,
  linkVal: unknown,
  visited = new Set<string>(),
): string | null {
  if (!Array.isArray(linkVal) || typeof linkVal[0] !== 'string') return null;
  const nodeId = linkVal[0];
  if (visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = graph[nodeId];
  if (!node) return null;
  if (node.class_type.startsWith('TextEncodeQwenImageEdit')) return String(node.inputs.prompt ?? '');
  if (node.class_type === 'CLIPTextEncode') {
    return typeof node.inputs.text === 'string' ? node.inputs.text.trim() : '';
  }
  if (node.class_type === 'ConditioningConcat') {
    return followPromptTextUpstream(graph, node.inputs.conditioning_to, visited);
  }
  if (node.class_type === 'ConditioningZeroOut') {
    return '';
  }
  if (
    node.class_type === 'ControlNetApplyAdvanced' ||
    node.class_type === 'ControlNetApply'
  ) {
    const slot = Number(linkVal[1] ?? 0);
    const branch = slot === 1 ? node.inputs.negative : (node.inputs.positive ?? node.inputs.conditioning);
    return followPromptTextUpstream(graph, branch, visited);
  }
  for (const v of Object.values(node.inputs)) {
    const found = followPromptTextUpstream(graph, v, visited);
    if (found !== null) return found;
  }
  return null;
}

function appendBlockToWorkspaceChain(
  ast: ScratchWorkspaceAst,
  newBlock: ScratchBlockNode,
  beforeOutput = true,
): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  let cursorId: string | undefined = ast.rootHatId;
  const chain: string[] = [];
  const seen = new Set<string>();
  while (cursorId && blocks[cursorId] && !seen.has(cursorId)) {
    seen.add(cursorId);
    chain.push(cursorId);
    cursorId = blocks[cursorId]!.nextId;
  }

  let insertAfterId = ast.rootHatId;
  if (beforeOutput) {
    const outIdx = chain.findIndex((id) => blocks[id]?.kind === 'image_output_stage');
    if (outIdx > 0) {
      insertAfterId = chain[outIdx - 1]!;
    } else if (chain.length > 0) {
      insertAfterId = chain[chain.length - 1]!;
    }
  } else if (chain.length > 0) {
    insertAfterId = chain[chain.length - 1]!;
  }

  const prev = blocks[insertAfterId]!;
  const oldNext = prev.nextId;
  blocks[insertAfterId] = { ...prev, nextId: newBlock.id };
  blocks[newBlock.id] = {
    ...newBlock,
    ...(oldNext ? { nextId: oldNext } : {}),
  };
  return { ...ast, blocks };
}

function insertBlockRightAfterKind(
  ast: ScratchWorkspaceAst,
  afterKinds: readonly string[],
  newBlock: ScratchBlockNode,
): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  let cursorId: string | undefined = ast.rootHatId;
  let targetId = ast.rootHatId;
  const seen = new Set<string>();
  while (cursorId && blocks[cursorId] && !seen.has(cursorId)) {
    seen.add(cursorId);
    if (afterKinds.includes(blocks[cursorId]!.kind)) {
      targetId = cursorId;
    }
    cursorId = blocks[cursorId]!.nextId;
  }
  const prev = blocks[targetId]!;
  const oldNext = prev.nextId;
  blocks[targetId] = { ...prev, nextId: newBlock.id };
  blocks[newBlock.id] = {
    ...newBlock,
    ...(oldNext ? { nextId: oldNext } : {}),
  };
  return { ...ast, blocks };
}

/**
 * Inspects an external wild `.png` (embedded `tEXt`/`iTXt`/`zTXt`) or `.json` (API Graph,
 * ComfyUI UI LiteGraph, or Scratch Workspace JSON) workflow, flags all RX 9070 XT / 8G crash
 * redlines and unsafe `.ckpt`/`.pt`/`.pickle` weights, and synthesizes a 100% guardrail-clean
 * `ScratchWorkspaceAst` ready for user-reviewed canvas import (`PROJECT_RULES.md §2 & §4.1`).
 */
export function inspectAndSanitizeWildWorkflow(
  input:
    | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly filename?: string }
    | { readonly kind: 'json_text'; readonly jsonText: string; readonly filename?: string }
    | { readonly kind: 'json_object'; readonly data: Record<string, unknown>; readonly filename?: string },
  options: InspectWildWorkflowOptions = {},
): WorkflowInspectionReport {
  const sourceFilename = (
    (input.filename ?? options.sourceFilename ?? '').trim() || 'imported-workflow.json'
  );
  const inspectedAt = options.nowIso ?? new Date().toISOString();
  const inspectionId = `wf_${Math.abs(normalizeDeterministicSeed(Date.now())).toString(36)}`;

  let sourceFormat: WildWorkflowSourceFormat = 'api_json';
  let pngChunkSource: 'prompt_and_workflow' | 'prompt_only' | 'workflow_only' | undefined;
  let rawGraph: ComfyPromptGraph | null = null;
  let importedScratchWs: ScratchWorkspaceAst | null = null;

  const parseJsonString = (raw: string, label: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new WorkflowInspectError(
        'E_WORKFLOW_INVALID_JSON',
        422,
        `${label}不是合法的 JSON 格式，请检查文件内容是否完整。`,
      );
    }
    const rec = asRecord(parsed);
    if (!rec) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_UNRECOGNIZED_SCHEMA',
        422,
        `${label}顶层必须是 JSON 对象。`,
      );
    }
    return rec;
  };

  if (input.kind === 'bytes') {
    if (input.bytes.length === 0) {
      throw new WorkflowInspectError('E_WORKFLOW_EMPTY_INPUT', 400, '导入的文件为空（0 字节）。');
    }
    const looksLikePng =
      input.bytes.length >= 8 && PNG_MAGIC.every((b, idx) => input.bytes[idx] === b);
    const firstNonWs = decodeUtf8(input.bytes.subarray(0, Math.min(64, input.bytes.length))).trimStart();

    if (looksLikePng || (!firstNonWs.startsWith('{') && /\.(png|jpg|jpeg|webp)$/i.test(sourceFilename))) {
      const pngMeta = extractComfyMetadataFromPng(input.bytes, {
        ...(options.inflateZlibBytes ? { inflateZlibBytes: options.inflateZlibBytes } : {}),
        ...(options.maxTotalDecodedBytes !== undefined
          ? { maxTotalDecodedBytes: options.maxTotalDecodedBytes }
          : {}),
        ...(options.maxTotalChunks !== undefined
          ? { maxTotalChunks: options.maxTotalChunks }
          : {}),
        ...(options.maxTextChunks !== undefined
          ? { maxTextChunks: options.maxTextChunks }
          : {}),
        ...(options.maxDuplicateKeyOccurrences !== undefined
          ? { maxDuplicateKeyOccurrences: options.maxDuplicateKeyOccurrences }
          : {}),
      });
      sourceFormat = 'png_embedded';
      if (pngMeta.scratchAstRaw) {
        const ast = parseJsonString(pngMeta.scratchAstRaw, 'PNG 内嵌积木配方');
        if (isScratchWorkspaceRecord(ast)) importedScratchWs = ast as unknown as ScratchWorkspaceAst;
      }
      if (pngMeta.promptRaw || pngMeta.workflowRaw) {
        pngChunkSource = pngMeta.promptRaw && pngMeta.workflowRaw
          ? 'prompt_and_workflow'
          : pngMeta.promptRaw ? 'prompt_only' : 'workflow_only';
      }

      if (!importedScratchWs && pngMeta.promptRaw) {
        const promptObj = parseJsonString(pngMeta.promptRaw, 'PNG 内嵌 prompt 元数据');
        rawGraph = tryExtractApiPromptGraph(promptObj);
      }
      if (!importedScratchWs && !rawGraph && pngMeta.workflowRaw) {
        const wfObj = parseJsonString(pngMeta.workflowRaw, 'PNG 内嵌 workflow 元数据');
        if (isScratchWorkspaceRecord(wfObj)) {
          importedScratchWs = wfObj as unknown as ScratchWorkspaceAst;
        } else if (Array.isArray(wfObj.nodes)) {
          rawGraph = convertLiteGraphToPromptGraph(wfObj);
        } else {
          rawGraph = tryExtractApiPromptGraph(wfObj);
        }
      }
    } else {
      const jsonText = decodeUtf8(input.bytes);
      return inspectAndSanitizeWildWorkflow(
        { kind: 'json_text', jsonText, filename: sourceFilename },
        options,
      );
    }
  } else {
    const rootObj =
      input.kind === 'json_text'
        ? parseJsonString(input.jsonText, '工作流文件')
        : input.data;

    if (rootObj.format === 'comfy-scratch-recipe' && options.decodeRecipe) {
      sourceFormat = 'scratch_workspace_json';
      importedScratchWs = options.decodeRecipe(input.kind === 'json_text' ? input.jsonText : JSON.stringify(rootObj)).workspace;
    } else if (isScratchWorkspaceRecord(rootObj)) {
      sourceFormat = 'scratch_workspace_json';
      importedScratchWs = rootObj as unknown as ScratchWorkspaceAst;
    } else if (Array.isArray(rootObj.nodes)) {
      sourceFormat = 'ui_litegraph_json';
      rawGraph = convertLiteGraphToPromptGraph(rootObj);
    } else {
      const extractedApi = tryExtractApiPromptGraph(rootObj);
      if (extractedApi) {
        sourceFormat = 'api_json';
        rawGraph = extractedApi;
      }
    }
  }

  // Branch A: Native ScratchWorkspaceAst JSON -> compile & sanitize any tampered block parameters
  if (importedScratchWs) {
    const compileOpts = options.installedCustomNodeIds
      ? { installedCustomNodeIds: options.installedCustomNodeIds }
      : undefined;
    const initialCompile = compileWorkspaceAst(importedScratchWs, compileOpts);
    const findings: WorkflowHealthFinding[] = [];
    const fixedBlocks: Record<string, ScratchBlockNode> = { ...importedScratchWs.blocks };
    const rootHat = fixedBlocks[importedScratchWs.rootHatId];
    if (rootHat && rootHat.kind === 'hat_workflow_entry') {
      fixedBlocks[importedScratchWs.rootHatId] = {
        ...rootHat,
        params: {
          ...rootHat.params,
          gateMode: 'review_first',
        },
      };
    }

    const diagToCategory = (code: CompileDiagnostic['code']): WorkflowHealthFinding['category'] =>
      code.includes('VIDEO_') ? 'redline_4_video' :
      code === 'E_RX9070_VAE_TILE_UNSAFE'
        ? 'redline_1_vae'
        : code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER'
          ? 'redline_2_sampler'
          : code === 'E_KREA2_CFG_LOCKED' || code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'
            ? 'redline_3_cfg'
            : 'security_weight';

    const incomingPrimarySampler = Object.values(importedScratchWs.blocks).find(
      (b) => b.kind === 'sampler_single_pass' && !b.disabled,
    );
    const incomingRawCfg =
      typeof incomingPrimarySampler?.params.cfg === 'number' &&
      Number.isFinite(incomingPrimarySampler.params.cfg)
        ? incomingPrimarySampler.params.cfg
        : null;

    const krea2CfgClampedSamplers: Array<{ readonly blockId: string; readonly rawCfg: number }> = [];

    if (!initialCompile.ok) {
      for (const diag of initialCompile.diagnostics) {
        if (diag.severity !== 'BLOCK') continue;
        for (const [bid, b] of Object.entries(fixedBlocks)) {
          if (b.kind === 'vae_unified_codec') {
            fixedBlocks[bid] = {
              ...b,
              params: {
                ...b.params,
                mode: 'decode_tiled',
                locked512x64: true,
                tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
                overlap: RX9070XT_LOCKED_VAE_OVERLAP,
                temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
                temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
              },
            };
          }
        }
      }
    }

    // External Scratch recipes must NEVER sneak in unlocked Krea 2 Turbo CFG != 1.0
    if (initialCompile.arch === 'krea2') {
      for (const [bid, b] of Object.entries(fixedBlocks)) {
        if (b.kind !== 'sampler_single_pass' && b.kind !== 'sampler_second_pass_expert') continue;
        const rawCfg =
          typeof b.params.cfg === 'number' && Number.isFinite(b.params.cfg)
            ? b.params.cfg
            : KREA2_LOCKED_CFG;
        const cfgOutOfLock = Math.abs(rawCfg - KREA2_LOCKED_CFG) > 1e-6;
        if (cfgOutOfLock || b.params.cfgExpertUnlocked === true) {
          fixedBlocks[bid] = {
            ...b,
            params: { ...b.params, cfg: KREA2_LOCKED_CFG, cfgExpertUnlocked: false },
          };
          if (cfgOutOfLock) {
            krea2CfgClampedSamplers.push({ blockId: bid, rawCfg });
          }
        }
      }
    }

    // Inspect disconnected and disabled drafts too. They may be reattached after import.
    const strippedUnsafeWeights: string[] = [];
    const weightKeys = new Set([
      'clipName1','clipName2','clipVisionName','ipadapterFile','videoModelName','videoTextEncoderName','videoVaeName',
      'ckptName', 'unetName', 'clipName', 'vaeName', 'externalVaeName',
      'loraName', 'controlNetName', 'upscaleModelName', 'detectorModelName',
    ]);
    for (const [bid, block] of Object.entries(fixedBlocks)) {
      const params = { ...block.params };
      for (const [key, raw] of Object.entries(params)) {
        if (!weightKeys.has(key) || typeof raw !== 'string' || !raw.trim()) continue;
        const allowed = ['unetName','clipName','clipName1','clipName2','videoModelName','videoTextEncoderName'].includes(key)
          ? /\.(safetensors|gguf)$/i : /\.safetensors$/i;
        if (safeWeight(raw, allowed.test('model.gguf')) && !raw.includes('..')) continue;
        strippedUnsafeWeights.push(raw);
        const fallback = BLOCK_CATALOG[block.kind]?.defaultParams[key];
        params[key] = typeof fallback === 'string' && allowed.test(fallback) ? fallback : '';
        if (!initialCompile.diagnostics.some(d =>
          d.blockId === bid && d.severity === 'BLOCK' && diagToCategory(d.code) === 'security_weight'
        )) {
          findings.push({
            id: 'weight_' + findings.length,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已移除不安全的权重引用',
            beforeSummaryZh: raw,
            afterActionZh: '已恢复安全默认值。',
            nodeRef: bid,
          });
        }
      }
      // Do not let an empty detector name implicitly reload a pickle-based default.
      fixedBlocks[bid] = block.params.detectorModelName && !params.detectorModelName
        ? { ...block, params, disabled: true }
        : { ...block, params };
    }

    const videoBlock = Object.values(fixedBlocks).find(b =>
      b.kind === 'video_motion_i2v' && b.params.engineMode === 'wan_i2v' && !b.disabled);
    if (videoBlock) {
      const [frames, edge, short] = videoLimits[resolveHardwareTierId(rootHat?.params.tier)];
      const p = { ...videoBlock.params };
      for (const key of ['tileSize','tile_size','overlap','temporal_size','temporal_overlap','temporalSize','temporalOverlap',
        'batchSize','batch_size']) delete p[key];
      const length = Math.min(frames,Math.max(9,Number(p.frameCount) || 33));
      p.frameCount = Math.floor((length-1)/4)*4+1;
      const canvas = Object.values(fixedBlocks).find(b => b.kind === 'latent_canvas_size');
      if (canvas) fixedBlocks[canvas.id] = { ...canvas, params: { ...canvas.params, batchSize: 1 } };
      if (initialCompile.diagnostics.some(d => d.code === 'E_VIDEO_TIER_FRAME_RES_EXCEEDED')) {
        p.width = edge;
        p.height = short;
      }
      fixedBlocks[videoBlock.id] = { ...videoBlock, params: p };
      for (const b of Object.values(fixedBlocks)) {
        if (!['sampler_second_pass_expert','detailer_face_refine'].includes(b.kind)) continue;
        const port = b.kind === 'detailer_face_refine' ? 'image_in' : 'latent_in';
        for (const target of Object.values(fixedBlocks)) {
          if (target.inputs[port] === b.id) fixedBlocks[target.id] = { ...target, inputs: {
            ...target.inputs, [port]: b.inputs[port],
          } };
        }
        fixedBlocks[b.id] = { ...b, disabled: true };
      }
    }
    const sanitizedWs: ScratchWorkspaceAst = {
      ...importedScratchWs,
      gateMode: 'review_first',
      blocks: fixedBlocks,
      updatedAt: inspectedAt,
    };

    // R2-21: Final compile determines real sanitization status (passing same installedCustomNodeIds)
    const verified = compileWorkspaceAst(sanitizedWs, compileOpts);
    const remainingBlockDiags = verified.diagnostics.filter((d) => d.severity === 'BLOCK');
    const remainingBlockKeys = new Set(
      remainingBlockDiags.map((d) => `${d.code}::${d.blockId ?? ''}`),
    );

    // Record resolved fixes (present in initial BLOCKs, gone after final compile)
    const initialBlockDiags = initialCompile.diagnostics.filter((d) => d.severity === 'BLOCK');
    const recordedCfgBlockIds = new Set<string>();
    let resolvedCount = findings.length;
    for (const diag of initialBlockDiags) {
      const key = `${diag.code}::${diag.blockId ?? ''}`;
      if (remainingBlockKeys.has(key)) continue;
      const category = diagToCategory(diag.code);
      if (category === 'redline_3_cfg' && diag.blockId) {
        recordedCfgBlockIds.add(diag.blockId);
      }
      resolvedCount += 1;
      findings.push({
        id: `fix_${findings.length + 1}`,
        category,
        severity: category === 'security_weight' ? 'SECURITY_BLOCK' : 'CRITICAL_REDLINE',
        titleZh: '已自动修复积木画布冲突项',
        beforeSummaryZh: diag.messageZh,
        afterActionZh: diag.remediationZh,
        ...(diag.blockId ? { nodeRef: diag.blockId } : {}),
      });
    }

    // Record unlocked Krea 2 CFG clamps that previously emitted WARN rather than BLOCK
    for (const clamped of krea2CfgClampedSamplers) {
      if (recordedCfgBlockIds.has(clamped.blockId)) continue;
      resolvedCount += 1;
      findings.push({
        id: `fix_${findings.length + 1}`,
        category: 'redline_3_cfg',
        severity: 'CRITICAL_REDLINE',
        titleZh: '已自动锁回 Krea 2 Turbo CFG = 1.0',
        beforeSummaryZh: `外部配方将 Krea 2 Turbo 采样器 CFG 设为 ${clamped.rawCfg}（并尝试绕过专家锁），在 RX 9070 XT 上会掉速减半并增加重绘死锁风险。`,
        afterActionZh: '已自动重置为 cfg = 1.0 并重新锁定 cfgExpertUnlocked = false。',
        nodeRef: clamped.blockId,
      });
    }

    // Record unresolved BLOCKs honestly so callers never mistake unfixed conflicts for safe imports
    for (const diag of remainingBlockDiags) {
      const category = diagToCategory(diag.code);
      findings.push({
        id: `unresolved_${findings.length + 1}`,
        category,
        severity: category === 'security_weight' ? 'SECURITY_BLOCK' : 'CRITICAL_REDLINE',
        titleZh: '存在未自动解决的阻断冲突（禁止直接应用）',
        beforeSummaryZh: diag.messageZh,
        afterActionZh: diag.remediationZh,
        ...(diag.blockId ? { nodeRef: diag.blockId } : {}),
      });
    }

    const tier = resolveHardwareTierId(sanitizedWs.blocks[sanitizedWs.rootHatId]?.params.tier);
    const arch: Exclude<ModelArch, 'universal'> =
      verified.arch === 'universal' ? 'illustrious' : verified.arch;
    const defaults = resolveArchSamplingDefaults(arch, tier);
    const sanitizedPrimarySampler = Object.values(sanitizedWs.blocks).find(
      (b) => b.kind === 'sampler_single_pass' && !b.disabled,
    );
    const sanitizedCfg =
      typeof sanitizedPrimarySampler?.params.cfg === 'number' &&
      Number.isFinite(sanitizedPrimarySampler.params.cfg)
        ? sanitizedPrimarySampler.params.cfg
        : defaults.cfg;
    const redlineCount = findings.filter((f) => f.severity === 'CRITICAL_REDLINE').length;
    const secCount = findings.filter((f) => f.severity === 'SECURITY_BLOCK').length;
    const required: CuratedCustomNodeId[] = [];
    if (arch === 'illustrious' && Object.values(fixedBlocks).some(b => !b.disabled &&
      b.kind === 'reference_character_lock' && (b.params.engineMode === 'ipadapter_plus' ||
      (b.params.engineMode === 'auto' && options.installedCustomNodeIds?.includes('comfyui_ipadapter_plus') !== false))))
      required.push('comfyui_ipadapter_plus');
    const gguf = Object.values(fixedBlocks).some(b => !b.disabled &&
      Object.entries(b.params).some(([k,v]) => weightKeys.has(k) && /\.gguf$/i.test(String(v))));
    if (gguf) required.push('comfyui_gguf');
    const hasRemainingBlocks = !verified.ok || remainingBlockDiags.length > 0;

    return {
      inspectionId,
      inspectedAt,
      sourceFilename,
      sourceFormat,
      ...(pngChunkSource ? { pngChunkSource } : {}),
      headlineZh: hasRemainingBlocks
        ? `清洗后仍有 ${Math.max(1, remainingBlockDiags.length)} 项未解决的阻断冲突（已自动修复 ${resolvedCount} 项），禁止直接替换当前画布`
        : findings.length === 0
          ? '积木工作流体检通过：零崩溃红线与安全风险，可直接导入画布'
          : `已拦截并自动清洗 ${resolvedCount} 项配置冲突，可安全导入画布`,
      safeWithoutChanges: !hasRemainingBlocks && findings.length === 0,
      redlineInterceptCount: redlineCount,
      securityInterceptCount: secCount,
      compatNoticeCount: 0,
      findings,
      extracted: {
        inferredArch: arch,
        archConfidence: 'exact',
        rawNodeCount: Object.keys(importedScratchWs.blocks).length,
        rawSamplerCount: 1,
        originalWidth: defaults.width,
        originalHeight: defaults.height,
        mappedTier: tier,
        seed: verified.seed,
        steps: defaults.steps,
        rawCfg: incomingRawCfg ?? defaults.cfg,
        sanitizedCfg,
        samplerName: defaults.samplerName,
        scheduler: defaults.scheduler,
        positivePrompt: '',
        negativePrompt: '',
        detectedBaseModel: null,
        usesGgufQuantization: gguf,
        keptSafeLoras: [],
        strippedUnsafeWeights,
        unsupportedCustomNodesSkipped: [],
        requiredCustomNodeIds: required,
        missingCustomNodeIds: required.filter(id => options.installedCustomNodeIds?.includes(id) === false),
      },
      sanitizedWorkspace: sanitizedWs,
      compileVerifiedOk: verified.ok && remainingBlockDiags.length === 0,
      compileDiagnostics: verified.diagnostics,
    };
  }

  if (!rawGraph || Object.keys(rawGraph).length === 0) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_UNRECOGNIZED_SCHEMA',
      422,
      '无法识别该 JSON 结构（既非 ComfyUI API 节点图，也非 UI LiteGraph 工作流）。',
    );
  }

  // Branch B: Full X-Ray Inspection & Automatic Redline Sanitization over Wild ComfyUI Graph
  // Check API graphs and normalized LiteGraph widgets before any sanitization
  // drops a node and hides the reason a recipe would freeze.
  if (frozenDenoiseNode(rawGraph) !== undefined) {
    throw new WorkflowInspectError('E_WORKFLOW_FROZEN_DENOISE', 422, FROZEN_DENOISE_REASON);
  }
  const entries = Object.entries(rawGraph);
  const findings: WorkflowHealthFinding[] = [];
  const strippedUnsafeWeights: string[] = [];
  const keptSafeLoras: WorkflowExtractedLoraRef[] = [];
  const unsupportedCustomNodes = new Set<string>();
  const requiredCustomNodes = new Set<CuratedCustomNodeId>();

  const first = (type: string) => entries.find(([,n]) => n.class_type === type)?.[1].inputs;
  const dual = first('DualCLIPLoader') ?? first('DualCLIPLoaderGGUF');
  const video = isVideo(rawGraph);
  const wan = first('WanImageToVideo') ?? first('EmptyHunyuanLatentVideo');
  const weight = (name: unknown, fallback: string, gguf = false) => {
    if (!name) return fallback;
    if (safeWeight(name,gguf)) return String(name);
    strippedUnsafeWeights.push(String(name));
    findings.push({ id: 'weight_' + findings.length, category: 'security_weight', severity: 'SECURITY_BLOCK',
      titleZh: '已隔离不安全权重', beforeSummaryZh: String(name), afterActionZh: '恢复为受信任的默认文件。' });
    return fallback;
  };
  const linked = (ref: unknown) => Array.isArray(ref) ? rawGraph?.[String(ref[0])]?.inputs : undefined;
  const imageName = (ref: unknown) => {
    const name = linked(ref)?.image;
    return typeof name === 'string' && !/[\\/:]/.test(name) && !name.includes('..') ? name : '';
  };
  let hasExplicitKrea = false;
  let hasExplicitIllustrious = false;
  let detectedBaseModel: string | null = null;
  let detectedClipModel: string | null = null;
  let detectedVaeModel: string | null = null;
  let usesGgufQuantization = false;

  const samplerNodes: Array<[string, ComfyNodeSpec]> = [];
  const bareVaeNodes: string[] = [];
  const unsafeTiledVaeNodes: Array<{ id: string; tile: unknown; overlap: unknown }> = [];
  let validTiledVaeCount = 0;
  const latentUpscaleNodes: string[] = [];
  let pixelUpscaleScaleBy: number | null = null;
  let pixelUpscaleModelName: string | null = null;
  let detectedControlNet: {
    readonly name: string;
    readonly strength: number;
    readonly image: string;
    readonly preprocessor: 'none' | 'canny_native' | 'openpose_dw' | 'depth_anything_v2' | 'lineart_anime';
  } | null = null;
  let hasInpaintNode = false;

  for (const [nodeId, node] of entries) {
    const ct = node.class_type;
    if (ct.startsWith('IPAdapter')) requiredCustomNodes.add('comfyui_ipadapter_plus');
    if (!KNOWN_CORE_NODE_CLASSES.has(ct)) {
      unsupportedCustomNodes.add(ct);
    }

    if (ct === 'UNETLoader' || ct === 'UnetLoaderGGUF') {
      hasExplicitKrea = true;
      const rawUnet = String(node.inputs.unet_name ?? '').trim();
      if (rawUnet) {
        const lower = rawUnet.toLowerCase();
        if (lower.endsWith('.gguf')) {
          detectedBaseModel = rawUnet;
          usesGgufQuantization = true;
          requiredCustomNodes.add('comfyui_gguf');
        } else if (lower.endsWith('.safetensors')) {
          detectedBaseModel = rawUnet;
        } else {
          strippedUnsafeWeights.push(rawUnet);
          findings.push({
            id: `sec_unet_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已隔离高危非安全格式主底座',
            beforeSummaryZh: `节点 #${nodeId} (${ct}) 引用了「${rawUnet}」（可能含可执行 Pickle 载荷）`,
            afterActionZh: '已拦截原危险权重并自动重绑至安全 .safetensors 多模态底座',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'CLIPLoader' || ct === 'CLIPLoaderGGUF') {
      const rawClip = String(node.inputs.clip_name ?? '').trim();
      const lower = rawClip.toLowerCase();
      if (lower.includes('qwen') || lower.includes('krea') || node.inputs.type === 'krea2' || node.inputs.type === 'qwen_image') {
        hasExplicitKrea = true;
      }
      if (rawClip) {
        if (lower.endsWith('.gguf')) {
          detectedClipModel = rawClip;
          usesGgufQuantization = true;
          requiredCustomNodes.add('comfyui_gguf');
        } else if (lower.endsWith('.safetensors')) {
          detectedClipModel = rawClip;
        } else {
          strippedUnsafeWeights.push(rawClip);
        }
      }
    } else if (ct === 'DualCLIPLoader' || ct === 'DualCLIPLoaderGGUF' || ct === 'EmptySD3LatentImage') {
      hasExplicitKrea = true;
      if (ct === 'DualCLIPLoaderGGUF') {
        usesGgufQuantization = true;
        requiredCustomNodes.add('comfyui_gguf');
      }
    } else if (ct === 'CheckpointLoaderSimple') {
      const rawCkpt = String(node.inputs.ckpt_name ?? '').trim();
      const lower = rawCkpt.toLowerCase();
      if (lower.includes('krea') || lower.includes('flux')) {
        hasExplicitKrea = true;
      } else {
        hasExplicitIllustrious = true;
      }
      if (rawCkpt) {
        if (lower.endsWith('.safetensors')) {
          detectedBaseModel = rawCkpt;
        } else {
          strippedUnsafeWeights.push(rawCkpt);
          findings.push({
            id: `sec_ckpt_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已拦截高危 .ckpt / Pickle 底座权重',
            beforeSummaryZh: `CheckpointLoaderSimple (#${nodeId}) 引用了「${rawCkpt}」（存在反序列化任意代码执行风险）`,
            afterActionZh: '已剥离 .ckpt 引用并切换至受信任的 Illustrious-XL-v2.0.safetensors 底座',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'VAELoader') {
      const rawVae = String(node.inputs.vae_name ?? '').trim();
      if (rawVae) {
        if (rawVae.toLowerCase().endsWith('.safetensors')) {
          detectedVaeModel = rawVae;
        } else {
          strippedUnsafeWeights.push(rawVae);
          findings.push({
            id: `sec_vae_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已拦截非 .safetensors 格式外挂 VAE',
            beforeSummaryZh: `VAELoader (#${nodeId}) 引用了「${rawVae}」`,
            afterActionZh: '已自动切换为安全内置或官方 .safetensors VAE',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'LoraLoader' || ct === 'LoraLoaderModelOnly') {
      const rawLora = String(node.inputs.lora_name ?? '').trim();
      const sm = typeof node.inputs.strength_model === 'number' ? node.inputs.strength_model : 0.75;
      const sc = typeof node.inputs.strength_clip === 'number' ? node.inputs.strength_clip : sm;
      if (rawLora) {
        if (rawLora.toLowerCase().endsWith('.safetensors') && !rawLora.includes('..')) {
          keptSafeLoras.push({
            loraName: rawLora,
            strengthModel: Math.max(-2, Math.min(2, Number(sm.toFixed(2)))),
            strengthClip: Math.max(-2, Math.min(2, Number(sc.toFixed(2)))),
          });
        } else {
          strippedUnsafeWeights.push(rawLora);
          findings.push({
            id: `sec_lora_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已剥离高危非 .safetensors 格式 LoRA',
            beforeSummaryZh: `${ct} (#${nodeId}) 引用了「${rawLora}」（违反仅限 .safetensors 安全铁律）`,
            afterActionZh: '已从导入积木链中隔离移除该危险 LoRA 节点',
            nodeRef: nodeId,
          });
        }
      }
    } else if (
      ct === 'KSampler' ||
      ct === 'KSamplerAdvanced' ||
      ct === 'SamplerCustom' ||
      ct === 'SamplerCustomAdvanced' ||
      ct === 'FaceDetailer'
    ) {
      samplerNodes.push([nodeId, node]);
      if (ct === 'FaceDetailer') {
        requiredCustomNodes.add('comfyui_impact_pack');
      }
    } else if (ct === 'VAEDecode') {
      bareVaeNodes.push(nodeId);
    } else if (ct === 'VAEDecodeTiled') {
      const tile = node.inputs.tile_size;
      const overlap = node.inputs.overlap;
      if (tile === RX9070XT_LOCKED_VAE_TILE_SIZE && overlap === RX9070XT_LOCKED_VAE_OVERLAP) {
        validTiledVaeCount += 1;
      } else {
        unsafeTiledVaeNodes.push({ id: nodeId, tile, overlap });
      }
    } else if (ct === 'LatentUpscale' || ct === 'LatentUpscaleBy') {
      latentUpscaleNodes.push(nodeId);
    } else if (ct === 'ImageScaleBy') {
      const sb = Number(node.inputs.scale_by ?? 1.5);
      if (Number.isFinite(sb) && sb > 1.01) {
        pixelUpscaleScaleBy = Math.min(4.0, Math.max(1.1, Number(sb.toFixed(2))));
      }
    } else if (ct === 'UpscaleModelLoader') {
      const um = String(node.inputs.model_name ?? '').trim();
      if (um.toLowerCase().endsWith('.safetensors')) {
        pixelUpscaleModelName = um;
      } else if (um) {
        strippedUnsafeWeights.push(um);
        pixelUpscaleModelName = '4x-UltraSharp.safetensors';
        findings.push({
          id: `sec_upscale_${nodeId}`,
          category: 'security_weight',
          severity: 'SECURITY_BLOCK',
          titleZh: '已替换非 .safetensors 超分权重',
          beforeSummaryZh: `UpscaleModelLoader (#${nodeId}) 引用了旧式「${um}」`,
          afterActionZh: '已自动替换为安全纯净的 4x-UltraSharp.safetensors 超分模型',
          nodeRef: nodeId,
        });
      }
    } else if (ct === 'VAEEncodeForInpaint' || ct === 'SetLatentNoiseMask') {
      hasInpaintNode = true;
    } else if (ct === 'DWPreprocessor' || ct === 'DepthAnythingV2Preprocessor' || ct === 'AnimeLineArtPreprocessor') {
      requiredCustomNodes.add('comfyui_controlnet_aux');
    }
  }

  // Detect optional ControlNet chain
  for (const [, node] of entries) {
    if (node.class_type === 'ControlNetLoader') {
      const rawCn = String(node.inputs.control_net_name ?? '').trim();
      let strength = 0.85;
      let prep: 'none' | 'canny_native' | 'openpose_dw' | 'depth_anything_v2' | 'lineart_anime' =
        'canny_native';
      let cnImage = 'controlnet_reference.png';

      for (const [, applyNode] of entries) {
        if (
          applyNode.class_type === 'ControlNetApplyAdvanced' ||
          applyNode.class_type === 'ControlNetApply'
        ) {
          if (typeof applyNode.inputs.strength === 'number') {
            strength = Math.max(0, Math.min(2, applyNode.inputs.strength));
          }
          const imgLink = applyNode.inputs.image;
          if (Array.isArray(imgLink) && typeof imgLink[0] === 'string') {
            const upstreamImgNode = rawGraph[imgLink[0]];
            if (upstreamImgNode?.class_type === 'Canny') prep = 'canny_native';
            else if (upstreamImgNode?.class_type === 'DWPreprocessor') prep = 'openpose_dw';
            else if (upstreamImgNode?.class_type === 'DepthAnythingV2Preprocessor') prep = 'depth_anything_v2';
            else if (upstreamImgNode?.class_type === 'AnimeLineArtPreprocessor') prep = 'lineart_anime';
            else if (upstreamImgNode?.class_type === 'LoadImage') {
              prep = 'none';
              if (typeof upstreamImgNode.inputs.image === 'string' && upstreamImgNode.inputs.image.trim()) {
                cnImage = upstreamImgNode.inputs.image.trim();
              }
            }
          }
        }
      }

      if (rawCn && !rawCn.toLowerCase().endsWith('.safetensors')) {
        strippedUnsafeWeights.push(rawCn);
        findings.push({
          id: 'sec_cn_weight',
          category: 'security_weight',
          severity: 'SECURITY_BLOCK',
          titleZh: '已替换非 .safetensors ControlNet 权重',
          beforeSummaryZh: `ControlNetLoader 引用了「${rawCn}」`,
          afterActionZh: '已自动切换为一合一 .safetensors 安全控图模型',
        });
      }
      detectedControlNet = {
        name: rawCn.toLowerCase().endsWith('.safetensors') ? rawCn : '',
        strength,
        image: cnImage,
        preprocessor: prep,
      };
    }
  }

  const inferredArch: Exclude<ModelArch, 'universal'> =
    dual?.type === 'flux' || first('FluxGuidance') ? 'flux' :
    hasExplicitKrea && !hasExplicitIllustrious
      ? 'krea2'
      : hasExplicitIllustrious && !hasExplicitKrea
        ? 'illustrious'
        : hasExplicitKrea
          ? 'krea2'
          : 'illustrious';
  const archConfidence =
    hasExplicitKrea || hasExplicitIllustrious ? 'exact' : 'heuristic_fallback';

  // Extract dimensions from EmptyLatentImage / EmptySD3LatentImage
  let originalWidth = inferredArch === 'krea2' ? 1536 : 1344;
  let originalHeight = inferredArch === 'krea2' ? 864 : 768;
  for (const [, node] of entries) {
    if (node.class_type === 'EmptyLatentImage' || node.class_type === 'EmptySD3LatentImage') {
      const w = Number(node.inputs.width);
      const h = Number(node.inputs.height);
      if (Number.isFinite(w) && w >= 64 && Number.isFinite(h) && h >= 64) {
        originalWidth = Math.round(w);
        originalHeight = Math.round(h);
        break;
      }
    }
  }
  if (wan) {
    originalWidth = Number(wan.width) || 832;
    originalHeight = Number(wan.height) || 480;
  }
  const edge = Math.max(originalWidth,originalHeight);
  const mappedTier = video ? (edge <= 832 ? 'safe_720p' : edge <= 960 ? 'balanced_864p' : 'high_1080p')
    : mapDimensionsToTier(originalWidth, originalHeight);
  for (const diag of videoDiagnostics(rawGraph,mappedTier)) {
    if (diag.severity !== 'BLOCK') continue;
    findings.push({ id: diag.code, category: 'redline_4_video', severity: 'CRITICAL_REDLINE',
      titleZh: '视频时序安全修复', beforeSummaryZh: diag.messageZh, afterActionZh: diag.remediationZh });
  }
  const tierDefaults = resolveArchSamplingDefaults(inferredArch, mappedTier);

  // Extract primary sampler settings & prompts
  const primarySamplerTuple = samplerNodes[0];
  const primarySampler = primarySamplerTuple?.[1];
  const rawSeed = Number(primarySampler?.inputs.seed ?? primarySampler?.inputs.noise_seed ?? 849201442);
  const seed = normalizeDeterministicSeed(Number.isFinite(rawSeed) ? rawSeed : 849201442);
  const rawSteps = Number(primarySampler?.inputs.steps ?? tierDefaults.steps);
  const steps = Math.max(1, Math.min(60, Math.round(Number.isFinite(rawSteps) ? rawSteps : tierDefaults.steps)));
  const rawCfgVal = Number(primarySampler?.inputs.cfg ?? tierDefaults.cfg);
  const rawCfg = Number.isFinite(rawCfgVal) && rawCfgVal > 0 ? Number(rawCfgVal.toFixed(2)) : tierDefaults.cfg;
  const samplerName =
    typeof primarySampler?.inputs.sampler_name === 'string' && primarySampler.inputs.sampler_name.trim()
      ? primarySampler.inputs.sampler_name.trim()
      : tierDefaults.samplerName;
  const scheduler =
    typeof primarySampler?.inputs.scheduler === 'string' && primarySampler.inputs.scheduler.trim()
      ? primarySampler.inputs.scheduler.trim()
      : tierDefaults.scheduler;

  // Follow only the active sampler branch, never an unrelated disconnected encode.
  const secondChunk = (link: unknown): string => {
    const seen = new Set<string>();
    while (Array.isArray(link) && typeof link[0] === 'string' && !seen.has(link[0])) {
      seen.add(link[0]);
      const current: ComfyNodeSpec | undefined = rawGraph?.[link[0]];
      if (!current) break;
      if (current.class_type === 'ConditioningConcat') {
        return followPromptTextUpstream(rawGraph!, current.inputs.conditioning_from) ?? '';
      }
      if (current.class_type === 'ConditioningCombine') link = current.inputs.conditioning_1;
      else if (/^ControlNetApply(?:Advanced)?$/.test(current.class_type)) {
        link = Number(link[1]) === 1 ? current.inputs.negative : current.inputs.positive;
      } else break;
    }
    return '';
  };
  const positiveTail = secondChunk(primarySampler?.inputs.positive);
  const negativeTail = secondChunk(primarySampler?.inputs.negative);
  let positivePrompt =
    (primarySampler ? followPromptTextUpstream(rawGraph, primarySampler.inputs.positive) : null) ?? '';
  let negativePrompt =
    (primarySampler ? followPromptTextUpstream(rawGraph, primarySampler.inputs.negative) : null) ?? '';

  if (!positivePrompt) {
    const textNodes = entries
      .filter(([, n]) => n.class_type === 'CLIPTextEncode' && typeof n.inputs.text === 'string')
      .map(([, n]) => String(n.inputs.text).trim())
      .filter(Boolean);
    if (textNodes[0]) positivePrompt = textNodes[0];
    if (!negativePrompt && textNodes[1]) negativePrompt = textNodes[1];
  }

  // -------------------------------------------------------------------------
  // Redline 1 Check: Bare VAEDecode or unsafe VAEDecodeTiled != 512/64
  // -------------------------------------------------------------------------
  if (bareVaeNodes.length > 0) {
    findings.push({
      id: 'redline_1_bare_vae',
      category: 'redline_1_vae',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 1 拦截：裸 VAEDecode 全图硬解码死锁风险',
      beforeSummaryZh: `原工作流使用未分块的 VAEDecode (#${bareVaeNodes.join(', #')})，在 16G ROCm / 8G 显存下极易爆显存或触发 HIP 静默死锁`,
      afterActionZh: '已自动替换为翡翠绿分块解码 VAEDecodeTiled（锁死 tile_size = 512, overlap = 64）',
      nodeRef: bareVaeNodes[0]!,
    });
  }
  if (unsafeTiledVaeNodes.length > 0) {
    const firstBad = unsafeTiledVaeNodes[0]!;
    findings.push({
      id: 'redline_1_bad_tile',
      category: 'redline_1_vae',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 1 拦截：高危 VAE 分块尺寸已修正',
      beforeSummaryZh: `节点 #${firstBad.id} 设置了 tile_size=${String(firstBad.tile)}, overlap=${String(firstBad.overlap)}（256/48 在 RX 9070 XT 下必发静默死锁且 /interrupt 无效）`,
      afterActionZh: '已强制锁回实测安全分块 tile_size = 512, overlap = 64',
      nodeRef: firstBad.id,
    });
  }
  if (bareVaeNodes.length === 0 && unsafeTiledVaeNodes.length === 0 && validTiledVaeCount === 0) {
    findings.push({
      id: 'opt_missing_vae',
      category: 'redline_1_vae',
      severity: 'AUTO_OPTIMIZED',
      titleZh: '已自动补齐安全分块 VAE 解码积木',
      beforeSummaryZh: '原节点图未显式包含 VAEDecodeTiled (512/64) 解码节点',
      afterActionZh: '已挂载翡翠绿统一分块 VAE 编解码积木（512/64 锁定）',
    });
  }

  // -------------------------------------------------------------------------
  // Redline 2 Check: Multi-KSampler / Implicit Latent Hires.fix
  // -------------------------------------------------------------------------
  const hadMultiSamplerOrLatentHires = samplerNodes.length > 1 || latentUpscaleNodes.length > 0;
  if (hadMultiSamplerOrLatentHires) {
    findings.push({
      id: 'redline_2_multi_sampler',
      category: 'redline_2_sampler',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 2 拦截：潜空间二遍采样 (Hires.fix) 防崩改写',
      beforeSummaryZh: `原工作流串联了 ${samplerNodes.length} 个采样器${latentUpscaleNodes.length > 0 ? '与 LatentUpscale 潜空间放大' : ''}，会掉速至 25~32 s/it 并有页文件耗尽死机风险`,
      afterActionZh: '已自动剥离第二采样器与潜空间放大，无损改写为「单遍采样 + 后期纯像素高清放大」',
      ...(samplerNodes[1]?.[0] ? { nodeRef: samplerNodes[1][0] } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Redline 3 Check: Krea 2 CFG != 1.0 & Inpaint Guardrail
  // -------------------------------------------------------------------------
  let sanitizedCfg = rawCfg;
  if (inferredArch === 'krea2') {
    if (Math.abs(rawCfg - KREA2_LOCKED_CFG) > 1e-4) {
      sanitizedCfg = KREA2_LOCKED_CFG;
      findings.push({
        id: 'redline_3_krea2_cfg',
        category: 'redline_3_cfg',
        severity: 'CRITICAL_REDLINE',
        titleZh: hasInpaintNode
          ? '红线 3 拦截：Krea 2 局部重绘 CFG > 1.0 必死锁风险'
          : '红线 3 拦截：Krea 2 多模态 CFG 偏离 1.0 掉速修正',
        beforeSummaryZh: `原工作流将采样器 CFG 设为 ${rawCfg}${hasInpaintNode ? ' 且含局部重绘节点（必发显存死锁）' : '（会导致推理速度减半）'}`,
        afterActionZh: '已自动锁回 Krea 2 最佳安全值 CFG = 1.0 并启用零开销负向条件',
        ...(primarySamplerTuple?.[0] ? { nodeRef: primarySamplerTuple[0] } : {}),
      });
    }
  } else {
    sanitizedCfg = Math.max(1.0, Math.min(15.0, rawCfg));
  }

  // Cross-arch mix check in wild graph
  if (hasExplicitKrea && hasExplicitIllustrious) {
    findings.push({
      id: 'arch_mixed_sanitized',
      category: 'topology_normalized',
      severity: 'SECURITY_BLOCK',
      titleZh: '已解除跨底座架构混联冲突',
      beforeSummaryZh: '原节点图同时混入了 Krea 2 多模态加载器与 SDXL Checkpoint 加载器',
      afterActionZh: `已按主链路收敛为单一纯净的 ${inferredArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)'} 积木流`,
    });
  }

  // Custom node & local availability checks
  const installedCustomSet = options.installedCustomNodeIds
    ? new Set(options.installedCustomNodeIds)
    : null;
  const missingCustomNodeIds: CuratedCustomNodeId[] = [];
  for (const reqNodeId of requiredCustomNodes) {
    if (installedCustomSet && !installedCustomSet.has(reqNodeId)) {
      missingCustomNodeIds.push(reqNodeId);
    }
  }

  if (usesGgufQuantization && missingCustomNodeIds.includes('comfyui_gguf')) {
    findings.push({
      id: 'compat_gguf_node_missing',
      category: 'custom_node_compat',
      severity: 'COMPAT_WARN',
      titleZh: '该工作流使用了 GGUF 低显存量化模型',
      beforeSummaryZh: `原工作流加载了「${detectedBaseModel ?? detectedClipModel ?? '*.gguf'}」，但当前尚未启用 ComfyUI-GGUF 扩展包`,
      afterActionZh:
        '已在积木链中保留该 .gguf 模型配置；运行前可在「环境/底座 -> 扩展节点」一键安装 ComfyUI-GGUF，或点击顶栏「一键修复」切回 .safetensors',
    });
  }

  if (unsupportedCustomNodes.size > 0) {
    const skippedList = [...unsupportedCustomNodes].slice(0, 6);
    findings.push({
      id: 'compat_wild_nodes_skipped',
      category: 'custom_node_compat',
      severity: 'COMPAT_WARN',
      titleZh: `已忽略 ${unsupportedCustomNodes.size} 类非核心野生插件节点`,
      beforeSummaryZh: `包含社区自定义算子：${skippedList.join(', ')}${unsupportedCustomNodes.size > 6 ? ' 等' : ''}`,
      afterActionZh: '已完整保留核心底座、提示词、LoRA 链、画幅与安全采样主干，剔除易缺失报错的野路子节点',
    });
  }

  // -------------------------------------------------------------------------
  // Synthesize Clean, Editable ScratchWorkspaceAst
  // -------------------------------------------------------------------------
  const presetSeedId =
    inferredArch !== 'illustrious'
      ? 'break_dimension_cinema_lighting'
      : 'delicate_brush_anime_wallpaper';
  let sanitizedWs = buildPresetWorkspaceAst(presetSeedId, {
    tier: mappedTier,
    gateMode: 'review_first',
    seed,
  });

  const cleanTitleBase = sourceFilename
    .replace(/\.(png|json)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .slice(0, 36);
  sanitizedWs = {
    ...sanitizedWs,
    title: cleanTitleBase ? `导入清洗 · ${cleanTitleBase}` : '导入清洗工作流',
    gateMode: 'review_first',
    updatedAt: inspectedAt,
  };

  // Patch built-in blocks in sanitizedWs
  const patchedBlocks: Record<string, ScratchBlockNode> = { ...sanitizedWs.blocks };
  const safeWidth = clampSafeDimension(originalWidth, tierDefaults.width);
  const safeHeight = clampSafeDimension(originalHeight, tierDefaults.height);

  for (const [bid, block] of Object.entries(patchedBlocks)) {
    if (block.kind === 'model_krea2_loader') {
      const nextParams: Record<string, BlockParamValue> = { ...block.params };
      if (detectedBaseModel) {
        nextParams.unetName = detectedBaseModel;
        if (detectedBaseModel.toLowerCase().endsWith('.gguf')) {
          nextParams.weightDtype = 'default';
        }
      }
      if (detectedClipModel) {
        nextParams.clipName = detectedClipModel;
      }
      if (
        detectedVaeModel &&
        !detectedVaeModel.toLowerCase().includes('sdxl') &&
        !detectedVaeModel.toLowerCase().includes('illustrious')
      ) {
        nextParams.vaeName = detectedVaeModel;
      }
      patchedBlocks[bid] = { ...block, params: nextParams };
    } else if (block.kind === 'model_illustrious_loader') {
      const nextParams: Record<string, BlockParamValue> = { ...block.params };
      if (detectedBaseModel) {
        nextParams.ckptName = detectedBaseModel;
        if (entries.some(([, n]) => n.class_type === 'ModelSamplingDiscrete' &&
            n.inputs.sampling === 'v_prediction' && n.inputs.zsnr === true)) {
          nextParams.sampling = 'v_prediction';
          nextParams.zsnr = true;
        }
      }
      if (
        detectedVaeModel &&
        !detectedVaeModel.toLowerCase().includes('qwen') &&
        !detectedVaeModel.toLowerCase().includes('krea2')
      ) {
        nextParams.externalVaeName = detectedVaeModel;
      }
      patchedBlocks[bid] = { ...block, params: nextParams };
    } else if (block.kind === 'prompt_positive' && positivePrompt) {
      if (inferredArch !== 'illustrious') {
        patchedBlocks[bid] = {
          ...block,
          params: { ...block.params, text: positivePrompt, narrativeText: positivePrompt },
        };
      } else {
        const parsedTags = positivePrompt
          .split(/[,，\n]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        patchedBlocks[bid] = {
          ...block,
          params: {
            ...block.params,
            tags: parsedTags.slice(0, 48),
            text: positivePrompt,
            ...(positiveTail ? { text2: positiveTail } : {}),
            narrativeText: positivePrompt,
          },
        };
      }
    } else if (block.kind === 'prompt_negative' && negativePrompt) {
      patchedBlocks[bid] = {
        ...block,
        params: { ...block.params, negativeText: negativePrompt,
          ...(negativeTail ? { text: negativePrompt, text2: negativeTail, tags: [] } : {}) },
      };
    } else if (block.kind === 'latent_canvas_size') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          width: safeWidth,
          height: safeHeight,
          lockToTier: safeWidth === tierDefaults.width && safeHeight === tierDefaults.height,
        },
      };
    } else if (block.kind === 'sampler_single_pass') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          seed,
          steps,
          cfg: sanitizedCfg,
          cfgExpertUnlocked: false,
          samplerName,
          scheduler,
        },
      };
    } else if (block.kind === 'vae_unified_codec') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          mode: 'decode_tiled',
          locked512x64: true,
          tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
          overlap: RX9070XT_LOCKED_VAE_OVERLAP,
          temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
          temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
        },
      };
    }
  }
  if (inferredArch === 'flux') {
    for (const [id,b] of Object.entries(patchedBlocks)) {
      if (b.arch !== 'universal') patchedBlocks[id] = { ...b, arch: 'flux' };
      if (b.kind !== 'model_krea2_loader') continue;
      const defaults = BLOCK_CATALOG.model_flux_loader.defaultParams;
      patchedBlocks[id] = { ...b, kind: 'model_flux_loader', arch: 'flux', params: {
        ...defaults, unetName: weight(detectedBaseModel,String(defaults.unetName),true),
        clipName1: weight(dual?.clip_name1,String(defaults.clipName1),true),
        clipName2: weight(dual?.clip_name2,String(defaults.clipName2),true),
        vaeName: weight(detectedVaeModel,String(defaults.vaeName)),
        guidance: Number(first('FluxGuidance')?.guidance ?? 1),
        fluxVariant: /kontext/i.test(detectedBaseModel ?? '') ? 'kontext' : first('FluxGuidance') ? 'dev' : 'schnell',
      } };
    }
  }
  sanitizedWs = { ...sanitizedWs, blocks: patchedBlocks };

  // Attach safe `.safetensors` LoRAs (filtering cross-arch incompatible paths)
  const archCompatibleLoras = keptSafeLoras.filter((item) => {
    const lower = item.loraName.toLowerCase().replace(/\\/g, '/');
    if (inferredArch === 'krea2' && (lower.startsWith('illustrious/') || lower.includes('/illustrious/'))) {
      return false;
    }
    if (inferredArch === 'illustrious' && (lower.startsWith('krea2/') || lower.includes('/krea2/'))) {
      return false;
    }
    return true;
  });

  archCompatibleLoras.slice(0, 6).forEach((loraRef, idx) => {
    const loraNode: ScratchBlockNode = {
      id: `imported_lora_${idx + 1}`,
      kind: 'lora_stack_item',
      category: 'lora',
      arch: 'universal',
      params: {
        ...BLOCK_CATALOG.lora_stack_item.defaultParams,
        loraName: loraRef.loraName,
        strengthModel: loraRef.strengthModel,
        strengthClip: inferredArch === 'krea2' ? 0 : loraRef.strengthClip,
        autoInjectTriggers: false,
      },
      inputs: {},
    };
    sanitizedWs = insertBlockRightAfterKind(
      sanitizedWs,
      ['model_krea2_loader', 'model_illustrious_loader', 'lora_stack_item'],
      loraNode,
    );
  });

  // Attach ControlNet block if present (auto-downgrading aux preprocessor to `canny_native` when `comfyui_controlnet_aux` is uninstalled)
  if (detectedControlNet) {
    const canUseAux = !installedCustomSet || installedCustomSet.has('comfyui_controlnet_aux');
    const effectivePrep =
      detectedControlNet.preprocessor !== 'none' &&
      detectedControlNet.preprocessor !== 'canny_native' &&
      !canUseAux
        ? 'canny_native'
        : detectedControlNet.preprocessor;
    const fallbackCnModel =
      inferredArch === 'krea2'
        ? 'flux-krea-union-controlnet-fp8.safetensors'
        : 'controlnet-union-sdxl-promax.safetensors';
    const cnNode: ScratchBlockNode = {
      id: 'imported_controlnet_1',
      kind: 'controlnet_guidance',
      category: 'conditioning',
      arch: 'universal',
      params: {
        ...BLOCK_CATALOG.controlnet_guidance.defaultParams,
        imagePath: detectedControlNet.image,
        controlNetName: detectedControlNet.name || fallbackCnModel,
        preprocessor: effectivePrep,
        strength: detectedControlNet.strength,
      },
      inputs: {},
    };
    sanitizedWs = insertBlockRightAfterKind(
      sanitizedWs,
      ['prompt_positive', 'prompt_negative'],
      cnNode,
    );
  }

  // Ensure pure-pixel upscale block exists when converting Latent Hires.fix or when original workflow had Upscale
  const alreadyHasUpscaleBlock = Object.values(sanitizedWs.blocks).some(
    (b) => b.kind === 'image_pixel_upscale',
  );
  if (hadMultiSamplerOrLatentHires || pixelUpscaleModelName || pixelUpscaleScaleBy !== null) {
    if (alreadyHasUpscaleBlock) {
      const nextBlocks = { ...sanitizedWs.blocks };
      for (const [bid, b] of Object.entries(nextBlocks)) {
        if (b.kind === 'image_pixel_upscale') {
          nextBlocks[bid] = {
            ...b,
            params: {
              ...b.params,
              mode: pixelUpscaleModelName ? 'upscale_model' : 'scale_by',
              scaleFactor: pixelUpscaleScaleBy ?? 1.5,
              upscaleModelName: pixelUpscaleModelName ?? '4x-UltraSharp.safetensors',
              useSecondSampler: false,
            },
          };
        }
      }
      sanitizedWs = { ...sanitizedWs, blocks: nextBlocks };
    } else {
      const upNode: ScratchBlockNode = {
        id: 'imported_upscale_1',
        kind: 'image_pixel_upscale',
        category: BLOCK_CATALOG.image_pixel_upscale.category,
        arch: 'universal',
        params: {
          ...BLOCK_CATALOG.image_pixel_upscale.defaultParams,
          mode: pixelUpscaleModelName ? 'upscale_model' : 'scale_by',
          scaleFactor: pixelUpscaleScaleBy ?? 1.5,
          upscaleModelName: pixelUpscaleModelName ?? '4x-UltraSharp.safetensors',
          useSecondSampler: false,
        },
        inputs: {},
      };
      sanitizedWs = appendBlockToWorkspaceChain(sanitizedWs, upNode, true);
    }
  }

  function appendCreative(kind: ScratchBlockNode['kind'], params: Record<string,BlockParamValue>) {
    const spec = BLOCK_CATALOG[kind];
    sanitizedWs = appendBlockToWorkspaceChain(sanitizedWs, {
      kind, category: spec.category, arch: 'universal', id: 'import_' + kind, inputs: {},
      params: { ...spec.defaultParams, ...params },
    });
  }
  const areas = entries.filter(([,n]) => n.class_type === 'ConditioningSetArea').slice(0,4);
  if (areas.length) {
    const params: Record<string,BlockParamValue> = { layoutMode: 'custom_boxes', overlapFeatherPx: 0 };
    const boxes = areas.map(([,n],i) => {
      const p = n.inputs;
      params['region'+(i+1)+'Prompt'] = followPromptTextUpstream(rawGraph!,p.conditioning) ?? '';
      params['region'+(i+1)+'Strength'] = Number(p.strength ?? 1);
      return [Number(p.x)/safeWidth,Number(p.y)/safeHeight,Number(p.width)/safeWidth,Number(p.height)/safeHeight];
    });
    appendCreative('regional_multi_subject',{ ...params,customBoxesJson: JSON.stringify(boxes) });
  }
  const ip = first('IPAdapterAdvanced');
  const edit = first('TextEncodeQwenImageEdit') ?? first('TextEncodeQwenImageEditPlus');
  const reference = linked(first('ReferenceLatent')?.latent);
  const scaled = linked(reference?.pixels);
  const stitch = first('ImageStitch');
  if (ip) {
    appendCreative('reference_character_lock', {
      engineMode: 'ipadapter_plus', weight: Number(ip.weight ?? .72),
      startAt: Number(ip.start_at ?? 0), endAt: Number(ip.end_at ?? .9),
      weightMode: ip.weight_type === 'composition' ? 'composition' : ip.weight_type === 'style transfer' ? 'style_transfer' : 'face_and_style',
      imagePath: imageName(ip.image),
      clipVisionName: weight(first('CLIPVisionLoader')?.clip_name, String(BLOCK_CATALOG.reference_character_lock.defaultParams.clipVisionName)),
      ipadapterFile: weight(first('IPAdapterModelLoader')?.ipadapter_file,''),
    });
  }
  if (edit || stitch || (reference && /kontext/i.test(detectedBaseModel ?? ''))) {
    appendCreative('image_instruction_edit', {
      imagePath: imageName(edit?.image ?? edit?.image1 ?? stitch?.image1 ?? scaled?.image),
      secondaryImagePath: imageName(edit?.image2 ?? stitch?.image2),
      instructionText: String(edit?.prompt ?? positivePrompt ?? ''),
    });
  } else if (reference && !ip) {
    appendCreative('reference_character_lock',{ imagePath: imageName(scaled?.image) });
  }
  if (video) {
    const [cap,maxW,maxH] = videoLimits[mappedTier];
    const defaults = BLOCK_CATALOG.video_motion_i2v.defaultParams;
    const length = Math.min(cap,Math.max(9,Number(wan?.length) || 33));
    appendCreative('video_motion_i2v', {
      engineMode: 'wan_i2v', frameCount: 4*Math.floor((length-1)/4)+1,
      width: Math.min(maxW,Math.max(64, Math.floor(originalWidth/8)*8 || maxW)),
      height: Math.min(maxW,Math.max(64, Math.floor(originalHeight/8)*8 || maxH)),
      sourceImagePath: imageName(wan?.start_image),
      videoModelName: weight(detectedBaseModel,String(defaults.videoModelName),true),
      videoTextEncoderName: weight(detectedClipModel,String(defaults.videoTextEncoderName),true),
      videoVaeName: weight(detectedVaeModel,String(defaults.videoVaeName)),
      fps: Math.min(60, Math.max(1,Number(first('SaveAnimatedWEBP')?.fps) || 16)),
      motionPrompt: positivePrompt ?? '',
    });
  }

  // Final compile verification (without blocking on uninstalled optional GGUF node so the AST itself is structurally verified;
  // also report runtime custom-node readiness diagnostics honestly)
  const compileCheck = compileWorkspaceAst(sanitizedWs);
  const remainingBranchBBlocks = compileCheck.diagnostics.filter((d) => d.severity === 'BLOCK');
  const redlineInterceptCount = findings.filter((f) => f.severity === 'CRITICAL_REDLINE').length;
  const securityInterceptCount = findings.filter((f) => f.severity === 'SECURITY_BLOCK').length;
  const compatNoticeCount = findings.filter((f) => f.severity === 'COMPAT_WARN').length;
  const safeWithoutChanges =
    compileCheck.ok &&
    remainingBranchBBlocks.length === 0 &&
    redlineInterceptCount === 0 &&
    securityInterceptCount === 0;

  let headlineZh: string;
  if (!compileCheck.ok || remainingBranchBBlocks.length > 0) {
    headlineZh = `清洗后仍有 ${Math.max(1, remainingBranchBBlocks.length)} 项未解决的阻断红线/冲突，禁止直接替换当前画布`;
  } else if (redlineInterceptCount > 0 && securityInterceptCount > 0) {
    headlineZh = `已拦截 ${redlineInterceptCount} 项显卡死锁红线与 ${securityInterceptCount} 项危险权重，自动清洗为安全单遍积木流`;
  } else if (redlineInterceptCount > 0) {
    headlineZh = `已自动修复 ${redlineInterceptCount} 项高危崩溃红线（分块 VAE 512/64 与单遍采样保护已生效）`;
  } else if (securityInterceptCount > 0) {
    headlineZh = `已隔离 ${securityInterceptCount} 项危险权重格式，仅保留安全 .safetensors / .gguf 配置`;
  } else {
    headlineZh = '工作流体检健康：未发现死锁红线或高危权重，可直接导入积木画布';
  }

  return {
    inspectionId,
    inspectedAt,
    sourceFilename,
    sourceFormat,
    ...(pngChunkSource ? { pngChunkSource } : {}),
    headlineZh,
    safeWithoutChanges,
    redlineInterceptCount,
    securityInterceptCount,
    compatNoticeCount,
    findings,
    extracted: {
      inferredArch,
      archConfidence,
      rawNodeCount: entries.length,
      rawSamplerCount: samplerNodes.length,
      originalWidth,
      originalHeight,
      mappedTier,
      seed,
      steps,
      rawCfg,
      sanitizedCfg,
      samplerName,
      scheduler,
      positivePrompt,
      negativePrompt,
      detectedBaseModel,
      usesGgufQuantization,
      keptSafeLoras: archCompatibleLoras,
      strippedUnsafeWeights,
      unsupportedCustomNodesSkipped: [...unsupportedCustomNodes],
      requiredCustomNodeIds: [...requiredCustomNodes],
      missingCustomNodeIds,
    },
    sanitizedWorkspace: sanitizedWs,
    compileVerifiedOk: compileCheck.ok,
    compileDiagnostics: compileCheck.diagnostics,
  };
}
