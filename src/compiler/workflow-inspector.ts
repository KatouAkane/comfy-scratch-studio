import { videoLimits } from './motion.js';
import { safeWeight } from './creative-guards.js';
import {
  BLOCK_CATALOG,
  KREA2_LOCKED_CFG,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type ComfyPromptGraph,
  type CompileDiagnostic,
  type CompileOutput,
  type CuratedCustomNodeId,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type WildWorkflowSourceFormat,
  type WorkflowHealthFinding,
  type WorkflowInspectionReport,
} from '../shared/index.js';
import { compileWorkspaceAst } from './compile.js';
import { normalizeDeterministicSeed, resolveArchSamplingDefaults, resolveHardwareTierId } from './presets.js';

import { asRecord, convertLiteGraphToPromptGraph, isScratchWorkspaceRecord, tryExtractApiPromptGraph } from './workflow-inspector/graph-format.js';
import { decodeUtf8, extractComfyMetadataFromPng, PNG_MAGIC } from './workflow-inspector/png-metadata.js';
import { inspectApiGraph } from './workflow-inspector/inspect-api-graph.js';
import { buildWorkflowDecompileReview } from './workflow-inspector/decompile-review.js';
import { captureLiteGraphReview, type CapturedLiteGraphReview } from './workflow-inspector/review-litegraph-capture.js';
import { WorkflowInspectError, type InspectWildWorkflowOptions } from './workflow-inspector/types.js';

export { convertLiteGraphToPromptGraph };
export { extractComfyMetadataFromPng };
export type { ExtractedPngComfyMeta, ExtractPngMetadataOptions } from './workflow-inspector/png-metadata.js';
export { WorkflowInspectError };
export type { InspectWildWorkflowOptions, WorkflowInspectErrorCode } from './workflow-inspector/types.js';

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
  const review = report.decompileReview;
  if (review && review.provenance.selected !== 'native_workspace' &&
      (review.hasOpaqueOutputDependency || review.status === 'invalid_topology' || review.status === 'budget_exceeded')) {
    return {
      allowed: false,
      remainingBlocks: remainingBlocks.length > 0 ? remainingBlocks : reportBlocks,
      reasonZh: '安全拦截：外部工作流输出仍有未验证依赖或无法完整审查，已保留原画布未替换。',
    };
  }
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
  let litegraphCapture: CapturedLiteGraphReview | undefined;
  let selectedLiteGraph = false;

  const normalizeLiteGraph = (graph: Record<string, unknown>): ComfyPromptGraph => {
    if (options.includeDecompileReview) {
      selectedLiteGraph = true;
      litegraphCapture = captureLiteGraphReview(graph);
    }
    return convertLiteGraphToPromptGraph(graph);
  };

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
          rawGraph = normalizeLiteGraph(wfObj);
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
      rawGraph = normalizeLiteGraph(rootObj);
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
      ...(options.includeDecompileReview ? {
        decompileReview: buildWorkflowDecompileReview(null, {
          selected: 'native_workspace', container: sourceFormat === 'png_embedded' ? 'png' : 'json',
          otherPngView: pngChunkSource ? 'not_examined' : 'not_present',
        }),
      } : {}),
    };
  }

  if (!rawGraph || Object.keys(rawGraph).length === 0) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_UNRECOGNIZED_SCHEMA',
      422,
      '无法识别该 JSON 结构（既非 ComfyUI API 节点图，也非 UI LiteGraph 工作流）。',
    );
  }

  const report = inspectApiGraph(rawGraph, options, { inspectionId, inspectedAt, sourceFilename, sourceFormat, pngChunkSource });
  if (!options.includeDecompileReview) return report;
  const kreaRemediated = report.compileVerifiedOk && report.extracted.inferredArch === 'krea2' &&
    report.extracted.archConfidence === 'exact' && report.sanitizedWorkspace.gateMode === 'review_first';
  const retainedLoraNames = kreaRemediated ? new Set(Object.values(report.sanitizedWorkspace.blocks)
    .filter(block => block.kind === 'lora_stack_item').map(block => block.params.loraName)) : null;
  return {
    ...report,
    decompileReview: buildWorkflowDecompileReview(rawGraph, {
      selected: selectedLiteGraph ? 'litegraph' : 'api_prompt',
      container: sourceFormat === 'png_embedded' ? 'png' : 'json',
      otherPngView: pngChunkSource === 'prompt_and_workflow' ? 'not_examined' : 'not_present',
      ...(litegraphCapture ? { litegraph: litegraphCapture } : {}),
      ...(retainedLoraNames ? {
        legacyKreaRemediation: {
          removedLoraNames: new Set(report.extracted.strippedUnsafeWeights.filter(name => !retainedLoraNames.has(name))),
        },
      } : {}),
      validatedIllustriousProjection: report.compileVerifiedOk && report.extracted.inferredArch === 'illustrious' &&
        report.extracted.archConfidence === 'exact',
    }),
  };
}
