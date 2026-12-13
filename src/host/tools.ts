import path from 'node:path';
import { inflateSync } from 'node:zlib';
import type { Context } from '@deepseek-ai/cordis';
import {
  applyHardwareTierToWorkspace,
  buildPresetWorkspaceAst,
  canApplySanitizedWorkflow,
  compileWorkspaceAst,
  HARDWARE_TIER_PRESETS,
  inspectAndSanitizeWildWorkflow,
  isHardwareTierId,
  isQuickStylePresetId,
  isValidSweepAxisKind,
  QUICK_STYLE_PRESETS,
  resolveHardwareTierId,
  stripDiagnosticEmoji,
  SweepPlanError,
} from '../compiler/index.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../dsh-ambient.js';
import {
  areArchitecturesCompatible,
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type BatchSweepPlanRequest,
  type ComfyAgentToolName,
  type CompileOutput,
  type CustomStylePresetRecord,
  type DeadlockRecoveryOffer,
  type HardwareBackendProfile,
  type HardwareTierId,
  type LoraLocalScanStats,
  type LoraRemoteSearchStatus,
  type ModelArch,
  type ProxyProbeStatus,
  type QueueJobRecord,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SeedDrawCount,
  type SimulatorMode,
  type SseEventType,
  type SweepAxisSpec,
  type TrainingApprovalTicket,
  type TrainingTargetMode,
} from '../shared/index.js';
import { BatchSweepError, type BatchSweepManager } from './batch-sweep-manager.js';
import type { ComfyClient } from './comfy-client.js';
import type { LoraHub } from './lora-hub.js';
import {
  GalleryLibraryError,
  type GalleryLibrary,
} from './gallery-library.js';
import {
  PresetLibraryError,
  type PresetLibrary,
} from './preset-library.js';
import type { ProcessManager } from './process-manager.js';
import {
  SameSeedForbiddenError,
  type IdleQueuePolicyState,
  type QueueLane,
  type QueueScheduler,
} from './queue-scheduler.js';
import {
  buildAiToolkitYamlConfig,
  estimateCloudTrainingCost,
  evaluateLocalHardwareRiskPrecheck,
  type TrainerHub,
} from './trainer-hub.js';
import {
  ALLOWED_WORKFLOW_FILE_EXTENSIONS,
  FileExtensionNotAllowedError,
  FileSizeLimitExceededError,
  MAX_WORKFLOW_IMPORT_BYTES,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
} from './network-security.js';

export interface HostToolsSettingsView {
  readonly comfySharedDir: string;
  readonly proxyUrl: string;
  readonly defaultTier: HardwareTierId;
  readonly comfyBaseUrl?: string;
  readonly simulatorMode?: SimulatorMode;
  readonly hardwareProfile?: HardwareBackendProfile;
}

export interface HostToolsController {
  readonly settings: HostToolsSettingsView;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly queueScheduler: QueueScheduler;
  readonly loraHub?: LoraHub;
  readonly trainerHub?: TrainerHub;
  readonly presetLibrary?: PresetLibrary;
  readonly galleryLibrary?: GalleryLibrary;
  readonly batchSweepManager?: BatchSweepManager;
  readonly bootstrapProvisioner?: import('./bootstrap-provisioner.js').BootstrapProvisioner;
  readonly customNodeManager?: import('./custom-node-manager.js').CustomNodeManager;
  readonly inspectEnvironment?: () => Promise<import('../shared/index.js').EnvironmentDiagnosticReport>;
  readonly scanLocalDistros?: (customRootDir?: string) => Promise<
    readonly import('../shared/index.js').DiscoveredDistroCandidate[]
  >;
  readonly resolveSharedDir?: () => Promise<string> | string;
  /** R2-17: Optional override for shared workflow file size ceiling (defaults to MAX_WORKFLOW_IMPORT_BYTES). */
  readonly maxWorkflowImportBytes?: number;
  /** R2-17: Optional injectable workflow parser for deterministic pre-parse rejection testing. */
  readonly inspectWorkflow?: typeof inspectAndSanitizeWildWorkflow;
  getWorkspace(): ScratchWorkspaceAst;
  setWorkspace(
    nextWorkspace: ScratchWorkspaceAst,
    meta?: {
      readonly source?: 'agent_tool' | 'agent_approval_request' | 'http_api';
      readonly changedBlockIds?: readonly string[];
      readonly actionSummaryZh?: string;
      readonly awaitingUserApproval?: boolean;
      readonly forceReviewFirst?: boolean;
    },
  ): CompileOutput;
  broadcastSse<T>(type: SseEventType, payload: T): void;
}

export const COMFY_AGENT_TOOL_NAMES: readonly ComfyAgentToolName[] = [
  'comfy_workspace_get',
  'comfy_workspace_patch',
  'comfy_preset_manage',
  'comfy_generate_submit',
  'comfy_queue_control',
  'comfy_lora_search',
  'comfy_train_prepare',
  'comfy_env_setup',
  'comfy_workflow_import',
  'comfy_gallery_manage',
  'comfy_batch_sweep',
];

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Tool execution aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getOrderedActiveChain(ast: ScratchWorkspaceAst): ScratchBlockNode[] {
  const chain: ScratchBlockNode[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined = ast.rootHatId;
  while (cursor && !visited.has(cursor)) {
    const node: ScratchBlockNode | undefined = ast.blocks[cursor];
    if (!node) break;
    visited.add(cursor);
    chain.push(node);
    cursor = node.nextId;
  }
  return chain;
}

function sanitizeAngleBracketsForToolText(text: string): string {
  return text.replace(/<(?=[a-zA-Z/!])/g, '‹');
}

function formatPromptPreviewForRender(rawPrompt: string, maxChars: number): string {
  const safe = sanitizeAngleBracketsForToolText(rawPrompt);
  if (safe.length <= maxChars) {
    return safe;
  }
  return `${safe.slice(0, maxChars)}… (truncated, shown ${maxChars} of ${rawPrompt.length} chars)`;
}

function bytesToMbText(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

interface BackendTruthReport {
  readonly backendState: string;
  readonly backendMode: 'rx9070xt_twin' | 'real_comfyui';
  readonly hardwareProfile: HardwareBackendProfile;
  readonly configuredBaseUrl: string;
  readonly activeBaseUrl: string | null;
  readonly verification: 'cold_not_listening' | 'probed_system_stats' | 'declared_unreachable';
  readonly liveSystemStatsReachable: boolean;
  readonly vramFreeBytes: number | null;
  readonly vramTotalBytes: number | null;
  readonly pagefileFreeBytes: number | null;
}

async function resolveEffectiveSharedDirForTools(controller: HostToolsController): Promise<string> {
  if (typeof controller.resolveSharedDir === 'function') {
    return await controller.resolveSharedDir();
  }
  return controller.settings.comfySharedDir;
}

async function probeBackendTruth(
  controller: HostToolsController,
  signal: AbortSignal,
): Promise<BackendTruthReport> {
  throwIfAborted(signal);
  const backendState = controller.processManager.state;
  const backendMode: 'rx9070xt_twin' | 'real_comfyui' =
    controller.settings.simulatorMode === 'rx9070xt_twin' ? 'rx9070xt_twin' : 'real_comfyui';
  const hardwareProfile: HardwareBackendProfile =
    controller.settings.hardwareProfile === 'cuda_nvidia' ? 'cuda_nvidia' : 'rocm_rx9070xt';
  const configuredBaseUrl = (controller.settings.comfyBaseUrl ?? 'http://127.0.0.1:8188').trim();

  if (backendState === 'cold_stopped') {
    return {
      backendState,
      backendMode,
      hardwareProfile,
      configuredBaseUrl,
      activeBaseUrl: null,
      verification: 'cold_not_listening',
      liveSystemStatsReachable: false,
      vramFreeBytes: null,
      vramTotalBytes: null,
      pagefileFreeBytes: null,
    };
  }

  const activeBaseUrl = controller.processManager.activeBaseUrl || configuredBaseUrl;
  if (typeof controller.comfyClient.getSystemStats !== 'function') {
    return {
      backendState,
      backendMode,
      hardwareProfile,
      configuredBaseUrl,
      activeBaseUrl,
      verification: 'declared_unreachable',
      liveSystemStatsReachable: false,
      vramFreeBytes: null,
      vramTotalBytes: null,
      pagefileFreeBytes: null,
    };
  }

  const probeAc = new AbortController();
  const onParentAbort = () => probeAc.abort(signal.reason);
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => probeAc.abort(new Error('probe timeout')), 1_200);
  timer.unref?.();

  try {
    const stats = await controller.comfyClient.getSystemStats(probeAc.signal);
    throwIfAborted(signal);
    const dev = stats?.devices?.[0];
    return {
      backendState,
      backendMode,
      hardwareProfile,
      configuredBaseUrl,
      activeBaseUrl,
      verification: 'probed_system_stats',
      liveSystemStatsReachable: true,
      vramFreeBytes: typeof dev?.vram_free === 'number' ? dev.vram_free : null,
      vramTotalBytes: typeof dev?.vram_total === 'number' ? dev.vram_total : null,
      pagefileFreeBytes:
        typeof stats?.system?.pagefile_free === 'number' ? stats.system.pagefile_free : null,
    };
  } catch (err) {
    if (signal.aborted) {
      throw createAbortError(signal);
    }
    void err;
    return {
      backendState,
      backendMode,
      hardwareProfile,
      configuredBaseUrl,
      activeBaseUrl,
      verification: 'declared_unreachable',
      liveSystemStatsReachable: false,
      vramFreeBytes: null,
      vramTotalBytes: null,
      pagefileFreeBytes: null,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }
}

function formatBackendTruthLine(backendInfoRaw: unknown, fallbackState: string): string {
  const info = asRecord(backendInfoRaw);
  const state = String(info.backendState ?? fallbackState);
  const mode = String(info.backendMode ?? 'unknown');
  const hw = typeof info.hardwareProfile === 'string' && info.hardwareProfile ? `, hw=${info.hardwareProfile}` : '';
  const verify = String(info.verification ?? 'declared');
  const activeUrl =
    typeof info.activeBaseUrl === 'string' && info.activeBaseUrl
      ? info.activeBaseUrl
      : 'not_listening (0MB on-demand)';
  const vramFree = bytesToMbText(info.vramFreeBytes as number | null | undefined);
  const vramTotal = bytesToMbText(info.vramTotalBytes as number | null | undefined);
  const vramPart = vramFree ? `, vramFree=${vramFree}${vramTotal ? `/${vramTotal}` : ''}` : '';
  return `${state} [mode=${mode}${hw}, endpoint=${activeUrl}, verify=${verify}${vramPart}]`;
}

function summarizeWorkspaceForModel(ast: ScratchWorkspaceAst, compiled: CompileOutput) {
  const chain = getOrderedActiveChain(ast);
  const tier = resolveHardwareTierId(ast.blocks[ast.rootHatId]?.params.tier);
  const arch = inferWorkspaceChainArch(ast);
  const effectiveArch = arch === 'universal' ? compiled.arch : arch;
  const tierDefaults =
    effectiveArch === 'illustrious'
      ? HARDWARE_TIER_PRESETS[tier].illustrious
      : HARDWARE_TIER_PRESETS[tier].krea2;
  const latentNode = chain.find((b) => b.kind === 'latent_canvas_size' && !b.disabled);
  const upscaleNode = chain.find((b) => b.kind === 'image_pixel_upscale' && !b.disabled);
  const baseWidth =
    typeof latentNode?.params.width === 'number' ? latentNode.params.width : tierDefaults.width;
  const baseHeight =
    typeof latentNode?.params.height === 'number' ? latentNode.params.height : tierDefaults.height;
  const rawScale =
    typeof upscaleNode?.params.upscaleFactor === 'number'
      ? upscaleNode.params.upscaleFactor
      : typeof upscaleNode?.params.scaleBy === 'number'
        ? upscaleNode.params.scaleBy
        : 1;
  const upscaleFactor = upscaleNode && rawScale > 1 ? rawScale : 1;
  const outputWidth = Math.round(baseWidth * upscaleFactor);
  const outputHeight = Math.round(baseHeight * upscaleFactor);

  const positiveNode = chain.find((b) => b.kind === 'prompt_positive');
  const negativeNode = chain.find((b) => b.kind === 'prompt_negative');
  const samplerNode = chain.find((b) => b.kind === 'sampler_single_pass');
  const loraNames = chain
    .filter((b) => b.kind === 'lora_stack_item' && !b.disabled)
    .map((b) => String(b.params.loraName ?? '').trim())
    .filter(Boolean);

  const positivePrompt =
    typeof positiveNode?.params.text === 'string'
      ? positiveNode.params.text
      : Array.isArray(positiveNode?.params.tags)
        ? positiveNode.params.tags.join(', ')
        : '';
  const negativePrompt =
    typeof negativeNode?.params.text === 'string'
      ? negativeNode.params.text
      : Array.isArray(negativeNode?.params.tags)
        ? negativeNode.params.tags.join(', ')
        : '';
  const steps =
    typeof samplerNode?.params.steps === 'number'
      ? samplerNode.params.steps
      : compiled.arch === 'illustrious'
        ? 24
        : 12;
  const cfg =
    typeof samplerNode?.params.cfg === 'number'
      ? samplerNode.params.cfg
      : compiled.arch === 'illustrious'
        ? 5.5
        : 1.0;
  const samplerName =
    typeof samplerNode?.params.samplerName === 'string'
      ? samplerNode.params.samplerName
      : tierDefaults.samplerName;
  const scheduler =
    typeof samplerNode?.params.scheduler === 'string'
      ? samplerNode.params.scheduler
      : tierDefaults.scheduler;

  const injectedTriggers: string[] = [];
  for (const b of chain) {
    if (b.kind !== 'lora_stack_item' || b.disabled) continue;
    if (b.params.autoInjectTriggers === false || !Array.isArray(b.params.triggerWords)) continue;
    for (const rawTrig of b.params.triggerWords) {
      if (typeof rawTrig === 'string' && rawTrig.trim()) {
        injectedTriggers.push(rawTrig.trim());
      }
    }
  }

  const promptGraph = compiled.comfyPrompt ?? {};
  let compiledPositivePrompt = positivePrompt;
  const ksamplerEntry = Object.values(promptGraph).find((n) => n.class_type === 'KSampler');
  if (ksamplerEntry) {
    let cursorRef = ksamplerEntry.inputs.positive;
    for (let depth = 0; depth < 6 && Array.isArray(cursorRef); depth += 1) {
      const refNode = promptGraph[String(cursorRef[0])];
      if (!refNode) break;
      if (refNode.class_type === 'CLIPTextEncode' && typeof refNode.inputs.text === 'string') {
        compiledPositivePrompt = refNode.inputs.text;
        break;
      }
      cursorRef = refNode.inputs.positive;
    }
  }

  const outputFilenamePrefixes = Object.values(promptGraph)
    .filter((n) => n.class_type === 'SaveImage' && typeof n.inputs.filename_prefix === 'string')
    .map((n) => String(n.inputs.filename_prefix));

  const comfyNodes = Object.entries(promptGraph).map(([nodeId, node]) => ({
    nodeId,
    classType: node.class_type,
  }));

  return {
    workspaceId: ast.workspaceId,
    title: ast.title,
    gateMode: ast.gateMode,
    arch,
    tier,
    tierLabelZh: HARDWARE_TIER_PRESETS[tier].labelZh,
    seed: compiled.seed,
    baseWidth,
    baseHeight,
    upscaleFactor,
    outputWidth,
    outputHeight,
    samplerName,
    scheduler,
    positivePrompt,
    positivePromptLength: positivePrompt.length,
    compiledPositivePrompt,
    compiledPositivePromptLength: compiledPositivePrompt.length,
    injectedTriggers,
    negativePrompt,
    negativePromptLength: negativePrompt.length,
    outputFilenamePrefixes,
    steps,
    cfg,
    vaeTiledLock: `${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}`,
    loraNames,
    activeBlocks: chain.map((b) => ({
      id: b.id,
      kind: b.kind,
      labelZh: BLOCK_CATALOG[b.kind]?.titleZh ?? b.kind,
      category: b.category,
      arch: b.arch,
      disabled: b.disabled === true,
    })),
    comfyNodeCount: comfyNodes.length,
    comfyNodes,
    detachedCount: ast.detachedRootIds.length,
    compileOk: compiled.ok,
    compileSummaryZh: compiled.summaryZh,
    diagnostics: compiled.diagnostics.map((d) => ({
      code: d.code,
      severity: d.severity,
      blockId: d.blockId ?? null,
      messageZh: d.messageZh,
      remediationZh: d.remediationZh,
    })),
  };
}

function resolveBuiltInWorkspaceId(currentWorkspaceId: string): string {
  return currentWorkspaceId.startsWith('ws_custom_') ? 'ws_default' : currentWorkspaceId;
}

function applyPresetWithDiffAndOptionalPreservation(
  beforeWs: ScratchWorkspaceAst,
  targetWs: ScratchWorkspaceAst,
  preserveCustomBlocks: boolean,
): {
  readonly workspace: ScratchWorkspaceAst;
  readonly changedBlockIds: string[];
  readonly removedBlockIds: string[];
  readonly preservedBlockIds: string[];
} {
  const beforeChain = getOrderedActiveChain(beforeWs);
  let mergedWs = targetWs;
  const preservedBlockIds: string[] = [];

  if (preserveCustomBlocks) {
    const blocksCopy: Record<string, ScratchBlockNode> = { ...mergedWs.blocks };
    const extraPostBlocks = beforeChain.filter(
      (b) =>
        !b.disabled &&
        (b.kind === 'image_pixel_upscale' || b.kind === 'detailer_face_refine') &&
        !Object.values(blocksCopy).some((nb) => nb.kind === b.kind && !nb.disabled),
    );
    for (const extra of extraPostBlocks) {
      const saveNode = Object.values(blocksCopy).find((nb) => nb.kind === 'image_output_stage');
      const prevNode = saveNode
        ? Object.values(blocksCopy).find((nb) => nb.nextId === saveNode.id)
        : Object.values(blocksCopy).find((nb) => nb.kind === 'vae_unified_codec');
      if (!prevNode) continue;
      const newId = blocksCopy[extra.id]
        ? generateUniqueBlockId({ ...mergedWs, blocks: blocksCopy }, extra.kind)
        : extra.id;
      const prevNextId = prevNode.nextId;
      blocksCopy[newId] = {
        ...extra,
        id: newId,
        inputs: { image_in: prevNode.id },
        ...(prevNextId ? { nextId: prevNextId } : {}),
      };
      blocksCopy[prevNode.id] = { ...prevNode, nextId: newId };
      if (prevNextId && blocksCopy[prevNextId]) {
        const downstream = blocksCopy[prevNextId]!;
        blocksCopy[prevNextId] = {
          ...downstream,
          inputs: { ...downstream.inputs, image_in: newId },
        };
      }
      preservedBlockIds.push(newId);
    }
    if (preservedBlockIds.length > 0) {
      mergedWs = { ...mergedWs, blocks: blocksCopy };
    }
  }

  const afterChain = getOrderedActiveChain(mergedWs);
  const afterIds = new Set(afterChain.map((b) => b.id));
  const removedBlockIds = beforeChain
    .map((b) => b.id)
    .filter((id) => !afterIds.has(id));

  const changedBlockIds: string[] = [];
  for (const afterBlock of afterChain) {
    const prevBlock = beforeWs.blocks[afterBlock.id];
    if (
      !prevBlock ||
      prevBlock.kind !== afterBlock.kind ||
      Boolean(prevBlock.disabled) !== Boolean(afterBlock.disabled) ||
      JSON.stringify(prevBlock.params) !== JSON.stringify(afterBlock.params) ||
      JSON.stringify(prevBlock.inputs) !== JSON.stringify(afterBlock.inputs)
    ) {
      changedBlockIds.push(afterBlock.id);
    }
  }
  if (changedBlockIds.length === 0 && removedBlockIds.length > 0) {
    changedBlockIds.push(mergedWs.rootHatId);
  }

  return {
    workspace: mergedWs,
    changedBlockIds,
    removedBlockIds,
    preservedBlockIds,
  };
}

function autoFixDiagnosticsOnAst(ast: ScratchWorkspaceAst, compiled: CompileOutput): {
  ast: ScratchWorkspaceAst;
  changedIds: string[];
} {
  const blocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  let detachedRootIds = [...ast.detachedRootIds];
  const changedIds = new Set<string>();
  const chain = getOrderedActiveChain(ast);
  const arch = inferWorkspaceChainArch(ast);

  for (const diag of compiled.diagnostics) {
    if (diag.severity !== 'BLOCK') continue;
    if (diag.code === 'E_RX9070_VAE_TILE_UNSAFE' && diag.blockId && blocks[diag.blockId]) {
      const target = blocks[diag.blockId]!;
      blocks[diag.blockId] = {
        ...target,
        params: {
          ...target.params,
          tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
          overlap: RX9070XT_LOCKED_VAE_OVERLAP,
        },
      };
      changedIds.add(diag.blockId);
    } else if (
      (diag.code === 'E_KREA2_CFG_LOCKED' || diag.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK') &&
      diag.blockId &&
      blocks[diag.blockId]
    ) {
      const target = blocks[diag.blockId]!;
      blocks[diag.blockId] = {
        ...target,
        params: {
          ...target.params,
          cfg: 1.0,
          expertCfgOverride: false,
        },
      };
      changedIds.add(diag.blockId);
    } else if (
      diag.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' &&
      diag.blockId &&
      blocks[diag.blockId]?.kind === 'detailer_face_refine'
    ) {
      const detTarget = blocks[diag.blockId]!;
      blocks[diag.blockId] = {
        ...detTarget,
        params: {
          ...detTarget.params,
          engineMode: 'zero_sampler_enhance',
        },
      };
      changedIds.add(diag.blockId);
    } else if (
      diag.code === 'E_SLOT_TYPE_MISMATCH' &&
      diag.blockId &&
      blocks[diag.blockId]?.kind === 'controlnet_guidance'
    ) {
      const cnTarget = blocks[diag.blockId]!;
      const prep = String(cnTarget.params.preprocessor ?? '');
      const cnName = String(cnTarget.params.controlNetName ?? '').trim();
      blocks[diag.blockId] = {
        ...cnTarget,
        params: {
          ...cnTarget.params,
          ...(prep !== 'none' && prep !== 'canny_native' ? { preprocessor: 'canny_native' } : {}),
          ...(!cnName.toLowerCase().endsWith('.safetensors')
            ? {
                controlNetName:
                  arch === 'krea2'
                    ? 'flux-krea-union-controlnet-fp8.safetensors'
                    : 'controlnet-union-sdxl-promax.safetensors',
              }
            : {}),
        },
      };
      changedIds.add(diag.blockId);
    } else if (
      (diag.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' || diag.code === 'E_ARCH_SLOT_MISMATCH') &&
      diag.blockId &&
      diag.blockId !== ast.rootHatId
    ) {
      const removeId = diag.blockId;
      const target = blocks[removeId];
      if (!target) continue;
      // Unlink from active chain
      for (const node of Object.values(blocks)) {
        if (node.nextId === removeId) {
          const { nextId: _omit, ...rest } = node;
          blocks[node.id] = target.nextId ? { ...rest, nextId: target.nextId } : rest;
          changedIds.add(node.id);
        }
      }
      const { nextId: _drop, ...detachedNode } = target;
      blocks[removeId] = detachedNode;
      if (!detachedRootIds.includes(removeId)) {
        detachedRootIds.push(removeId);
      }
      changedIds.add(removeId);

      // Rewire any latent_in pointing at detached second sampler back to primary sampler
      const primarySampler = chain.find((b) => b.kind === 'sampler_single_pass');
      const primaryModel = chain.find(
        (b) => b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
      );
      for (const [id, node] of Object.entries(blocks)) {
        let updatedInputs: Record<string, string | undefined> | null = null;
        for (const [portId, refId] of Object.entries(node.inputs)) {
          if (refId === removeId) {
            updatedInputs ??= { ...node.inputs };
            if (portId === 'latent_in' && primarySampler) {
              updatedInputs[portId] = primarySampler.id;
            } else if (portId === 'model_in' && primaryModel) {
              updatedInputs[portId] = primaryModel.id;
            } else {
              updatedInputs[portId] = undefined;
            }
          }
        }
        if (updatedInputs) {
          blocks[id] = { ...node, inputs: updatedInputs };
          changedIds.add(id);
        }
      }
    }
  }

  // Ensure Krea 2 sampler stays locked at cfg=1.0 if requested
  if (arch === 'krea2') {
    for (const node of Object.values(blocks)) {
      if (node.kind === 'sampler_single_pass' && node.params.cfg !== 1.0 && !node.params.expertCfgOverride) {
        blocks[node.id] = {
          ...node,
          params: { ...node.params, cfg: 1.0 },
        };
        changedIds.add(node.id);
      }
    }
  }

  return {
    ast: {
      ...ast,
      blocks,
      detachedRootIds,
      updatedAt: new Date().toISOString(),
    },
    changedIds: [...changedIds],
  };
}

function generateUniqueBlockId(ast: ScratchWorkspaceAst, prefix: string): string {
  let index = 1;
  while (ast.blocks[`${prefix}_${index}`]) {
    index += 1;
  }
  return `${prefix}_${index}`;
}

function serializeJobSummary(job: QueueJobRecord) {
  return {
    jobId: job.jobId,
    promptId: job.promptId ?? null,
    workspaceId: job.workspaceId,
    arch: job.arch,
    tier: job.tier,
    seed: job.seed,
    status: job.status,
    progressStep: job.progressStep,
    totalSteps: job.totalSteps,
    secPerIter: typeof job.secPerIter === 'number' ? job.secPerIter : null,
    outputImageUrls: [...job.outputImageUrls],
    deadlockNodeId: job.deadlockNodeId ?? null,
    retryForbiddenSameSeed: job.retryForbiddenSameSeed,
    errorMessage: job.errorMessage ?? null,
  };
}

function serializeOffer(offer: DeadlockRecoveryOffer) {
  return {
    jobId: offer.jobId,
    forbiddenSeed: offer.forbiddenSeed,
    suggestedSeed: offer.suggestedSeed,
    previousTier: offer.previousTier,
    downgradedTier: offer.downgradedTier,
    reasonZh: offer.reasonZh,
    recoveredInMs: offer.recoveredInMs,
  };
}

function serializeIdleState(state: IdleQueuePolicyState) {
  return {
    awayModeEnabled: state.awayModeEnabled,
    autoIdleDetectionEnabled: state.autoIdleDetectionEnabled,
    systemIdleThresholdMs: state.systemIdleThresholdMs,
    pauseOnUserReturn: state.pauseOnUserReturn,
    pausedByReturn: state.pausedByReturn,
    autoIdleActive: state.autoIdleActive,
  };
}

function waitForJobSettlement(
  queueScheduler: QueueScheduler,
  jobId: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<QueueJobRecord> {
  return new Promise((resolve, reject) => {
    const isTerminal = (status: QueueJobRecord['status']) =>
      status === 'succeeded' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'deadlocked_terminated';

    const existing = queueScheduler.getJob(jobId);
    if (existing && isTerminal(existing.status)) {
      resolve(existing);
      return;
    }

    if (signal.aborted) {
      reject(createAbortError(signal));
      return;
    }

    let settled = false;
    const cleanup = () => {
      clearInterval(pollTimer);
      clearTimeout(maxTimer);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    const pollTimer = setInterval(() => {
      const current = queueScheduler.getJob(jobId);
      if (current && isTerminal(current.status)) {
        settled = true;
        cleanup();
        resolve(current);
      }
    }, 35);

    const maxTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const latest = queueScheduler.getJob(jobId);
      if (latest) {
        resolve(latest);
      } else {
        reject(new Error(`Timed out waiting for job ${jobId}`));
      }
    }, timeoutMs);
  });
}

/**
 * Creates all 6 canonical DeepSeek Agent Tool definitions conforming strictly to
 * `@deepseek-ai/dsh-tools` JSON Schema subset, lossless JSON outputs, pure-text
 * `output.render`, structured `output.presentationMeta`, and cooperative `exec.signal`.
 */
export function createComfyAgentTools(controller: HostToolsController): readonly ToolDefinition[] {
  const workspaceGetTool: ToolDefinition = {
    name: 'comfy_workspace_get',
    description:
      'Read the current Scratch block workspace AST, active architecture (Krea 2 Turbo / Illustrious), RX 9070 XT 16G compile diagnostics, queue status, and optionally installed local models/LoRAs.',
    parameters: {
      type: 'object',
      properties: {
        includeModels: {
          type: 'boolean',
          description: 'When true, also scan ComfyUI-Shared for local UNet/Checkpoint/LoRA/VAE files.',
        },
        includeRawAst: {
          type: 'boolean',
          description: 'When true, include the full ScratchWorkspaceAst JSON object.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'object' },
          backendState: { type: 'string' },
          backendInfo: { type: 'object' },
          queueDepth: { type: 'integer' },
          idleQueueDepth: { type: 'integer' },
          recoveryOfferCount: { type: 'integer' },
          models: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          workspace: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        },
        required: ['ok', 'summary', 'backendState', 'queueDepth', 'idleQueueDepth', 'recoveryOfferCount'],
      },
      render(rawArgs, rawValue): ContentBlock[] {
        const args = asRecord(rawArgs);
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        const baseW = Number(summary.baseWidth ?? 0);
        const baseH = Number(summary.baseHeight ?? 0);
        const outW = Number(summary.outputWidth ?? baseW);
        const outH = Number(summary.outputHeight ?? baseH);
        const resText =
          baseW > 0 && baseH > 0
            ? outW !== baseW || outH !== baseH
              ? `${baseW}x${baseH} -> ${outW}x${outH}`
              : `${baseW}x${baseH}`
            : 'auto';

        const activeBlocks = Array.isArray(summary.activeBlocks)
          ? (summary.activeBlocks as Array<Record<string, unknown>>)
          : [];
        const comfyNodes = Array.isArray(summary.comfyNodes)
          ? (summary.comfyNodes as Array<Record<string, unknown>>)
          : [];

        const injectedTriggers = Array.isArray(summary.injectedTriggers)
          ? (summary.injectedTriggers as string[])
          : [];
        const outputPrefixes = Array.isArray(summary.outputFilenamePrefixes)
          ? (summary.outputFilenamePrefixes as string[])
          : [];
        const includeFullRaw = args.includeRawAst === true;

        const lines = [
          `Workspace: ${sanitizeAngleBracketsForToolText(String(summary.title ?? ''))} (${String(summary.workspaceId ?? '')})`,
          `Arch: ${String(summary.arch ?? '')} | Tier: ${String(summary.tierLabelZh ?? summary.tier ?? '')} | Resolution: ${resText} | Steps: ${String(summary.steps ?? '')} | CFG: ${String(summary.cfg ?? '')} | Sampler: ${String(summary.samplerName ?? '')}/${String(summary.scheduler ?? '')} | Seed: ${String(summary.seed ?? '')} | Gate: ${String(summary.gateMode ?? '')}`,
          ...(outputPrefixes.length > 0 ? [`Output Filename Prefix: ${outputPrefixes.join(', ')}`] : []),
          `Compile: ${summary.compileOk === true ? 'OK' : 'BLOCKED'} — ${sanitizeAngleBracketsForToolText(String(summary.compileSummaryZh ?? ''))}`,
          `Backend: ${formatBackendTruthLine(value.backendInfo, String(value.backendState ?? ''))} | Queue: ${String(value.queueDepth ?? 0)} | IdleQueue: ${String(value.idleQueueDepth ?? 0)}`,
        ];

        if (activeBlocks.length > 0) {
          const blockChainText = activeBlocks
            .map(
              (b) =>
                `${String(b.id ?? '')}:${String(b.kind ?? '')}${b.disabled === true ? '(off)' : ''}`,
            )
            .join(' -> ');
          lines.push(`Scratch Blocks (${activeBlocks.length}): ${blockChainText}`);
        }
        if (comfyNodes.length > 0) {
          const nodeGraphText = comfyNodes
            .map((n) => `#${String(n.nodeId ?? '')}:${String(n.classType ?? '')}`)
            .join(', ');
          lines.push(`Compiled ComfyUI Nodes (${comfyNodes.length}): ${nodeGraphText}`);
        }

        if (typeof summary.positivePrompt === 'string' && summary.positivePrompt.trim()) {
          const posText = includeFullRaw
            ? sanitizeAngleBracketsForToolText(summary.positivePrompt)
            : formatPromptPreviewForRender(summary.positivePrompt, 260);
          lines.push(
            `Positive Prompt (len=${summary.positivePrompt.length} chars, rawPromptIncluded=${String(includeFullRaw)}): ${posText}`,
          );
        }
        if (injectedTriggers.length > 0) {
          const compiledPos = String(summary.compiledPositivePrompt ?? summary.positivePrompt ?? '');
          lines.push(
            `Injected LoRA Triggers (${injectedTriggers.length}): ${sanitizeAngleBracketsForToolText(injectedTriggers.join(', '))} -> Compiled Positive (len=${compiledPos.length} chars): ${formatPromptPreviewForRender(compiledPos, 260)}`,
          );
        }
        if (typeof summary.negativePrompt === 'string' && summary.negativePrompt.trim()) {
          const negText = includeFullRaw
            ? sanitizeAngleBracketsForToolText(summary.negativePrompt)
            : formatPromptPreviewForRender(summary.negativePrompt, 180);
          lines.push(
            `Negative Prompt (len=${summary.negativePrompt.length} chars, rawPromptIncluded=${String(includeFullRaw)}): ${negText}`,
          );
        }

        if (value.models && typeof value.models === 'object' && !Array.isArray(value.models)) {
          const m = asRecord(value.models);
          const fmtList = (arr: unknown): string => {
            if (!Array.isArray(arr) || arr.length === 0) return '(0)';
            const strs = arr.map((x) => String(x));
            return `(${strs.length}) ${strs.slice(0, 12).join(', ')}${strs.length > 12 ? ` … (+${strs.length - 12} more)` : ''}`;
          };
          lines.push(
            `Local Models Scan [sharedRoot=${String(m.sharedRoot ?? '')}, directoryExists=${String(m.directoryExists === true)}]:`,
            `  checkpoints=${fmtList(m.checkpoints)} | unet=${fmtList(m.unetModels)} | clip=${fmtList(m.clipModels)} | vae=${fmtList(m.vaeModels)} | loras=${fmtList(m.loras)} | upscale=${fmtList(m.upscaleModels)}`,
          );
        }

        if (value.workspace && typeof value.workspace === 'object' && !Array.isArray(value.workspace)) {
          lines.push(
            `Raw ScratchWorkspaceAst JSON:\n${sanitizeAngleBracketsForToolText(JSON.stringify(value.workspace, null, 2))}`,
          );
        }

        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        return {
          toolKind: 'workspace_get',
          title: summary.title ?? '',
          arch: summary.arch ?? 'krea2',
          tier: summary.tier ?? 'balanced_864p',
          gateMode: summary.gateMode ?? 'review_first',
          compileOk: summary.compileOk === true,
          backendState: value.backendState ?? 'cold_stopped',
          blockCount: Array.isArray(summary.activeBlocks) ? summary.activeBlocks.length : 0,
        };
      },
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const ast = controller.getWorkspace();
      const compiled = compileWorkspaceAst(ast);
      const backendInfo = await probeBackendTruth(controller, exec.signal);
      let models: Record<string, unknown> | null = null;
      if (args.includeModels === true) {
        const sharedDir = await resolveEffectiveSharedDirForTools(controller);
        const warm =
          controller.processManager.state === 'ready_idle' ||
          controller.processManager.state === 'executing';
        const catalog = await controller.comfyClient.discoverModels(sharedDir, {
          queryObjectInfo: warm,
        });
        throwIfAborted(exec.signal);
        models = {
          sharedRoot: catalog.sharedRoot,
          directoryExists: catalog.directoryExists,
          unetModels: [...catalog.unetModels],
          clipModels: [...catalog.clipModels],
          vaeModels: [...catalog.vaeModels],
          checkpoints: [...catalog.checkpoints],
          loras: [...catalog.loras],
          upscaleModels: [...catalog.upscaleModels],
        };
      }
      return {
        ok: true,
        summary: summarizeWorkspaceForModel(ast, compiled),
        backendState: controller.processManager.state,
        backendInfo,
        queueDepth: controller.queueScheduler.getQueueDepth(),
        idleQueueDepth: controller.queueScheduler.getIdleQueueDepth(),
        recoveryOfferCount: controller.queueScheduler.getRecoveryOffersSnapshot().length,
        models,
        workspace: args.includeRawAst === true ? ast : null,
      };
    },
  };

  const workspacePatchTool: ToolDefinition = {
    name: 'comfy_workspace_patch',
    description:
      'Atomically assemble or edit Scratch blocks (apply Krea 2 / Illustrious quick preset, switch RX 9070 XT safety tier, update positive/negative prompts, seed/steps/cfg, add compatible LoRA, remove blocks, or auto-fix redlines). Compiles immediately and NEVER starts generation or flips gateMode to auto_run. For new or niche characters beyond the base model training cutoff (~2024), use comfy_lora_search with character aliases or trending to find a .safetensors LoRA for user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        presetId: {
          type: 'string',
          description:
            'Optional built-in quick preset ID (break_dimension_cinema_lighting / delicate_brush_anime_wallpaper) or saved custom_* preset ID / Chinese title to expand onto the canvas.',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional RX 9070 XT hardware safety tier.',
        },
        positivePrompt: {
          type: 'string',
          description: 'Updated positive prompt text (natural language for Krea 2 or comma-separated Danbooru tags for Illustrious).',
        },
        negativePrompt: {
          type: 'string',
          description: 'Updated negative prompt text.',
        },
        seed: {
          type: 'integer',
          description: 'Deterministic positive integer seed.',
        },
        steps: {
          type: 'integer',
          description: 'Sampling steps override.',
        },
        cfg: {
          type: 'number',
          description: 'CFG scale (note: Krea 2 Turbo locks cfg=1.0 unless expert override is explicitly enabled without large mask).',
        },
        addLora: {
          type: 'object',
          properties: {
            loraName: { type: 'string', description: 'Local .safetensors LoRA filename.' },
            arch: { type: 'string', enum: ['krea2', 'illustrious'] },
            strengthModel: { type: 'number' },
            strengthClip: { type: 'number' },
            triggerWords: { type: 'array', items: { type: 'string' } },
            autoInjectTriggers: { type: 'boolean' },
          },
          required: ['loraName'],
          additionalProperties: false,
        },
        img2img: {
          type: 'object',
          properties: {
            imagePath: {
              type: 'string',
              description: 'Relative filename inside ComfyUI input directory for Img2Img.',
            },
            denoise: {
              type: 'number',
              description: 'Denoise strength (0.10 to 1.00; e.g. 0.62 for style transfer).',
            },
            scaleToTierCanvas: { type: 'boolean' },
          },
          required: ['imagePath'],
          additionalProperties: false,
        },
        controlnet: {
          type: 'object',
          properties: {
            imagePath: {
              type: 'string',
              description: 'Relative filename inside ComfyUI input directory for ControlNet.',
            },
            controlNetName: {
              type: 'string',
              description: 'ControlNet .safetensors filename (e.g. controlnet-union-sdxl-promax.safetensors).',
            },
            preprocessor: {
              type: 'string',
              enum: ['none', 'canny_native', 'openpose_dw', 'depth_anything_v2', 'lineart_anime'],
            },
            strength: { type: 'number' },
            startPercent: { type: 'number' },
            endPercent: { type: 'number' },
          },
          required: ['imagePath'],
          additionalProperties: false,
        },
        faceDetailer: {
          type: 'object',
          properties: {
            engineMode: {
              type: 'string',
              enum: ['zero_sampler_enhance', 'native_crop_512', 'impact_pack_yolo'],
            },
            focusPreset: {
              type: 'string',
              enum: ['portrait_upper_center', 'center_square', 'custom_box'],
            },
            denoise: { type: 'number' },
            featherPx: { type: 'integer' },
          },
          additionalProperties: false,
        },
        pixelUpscale: {
          type: 'object',
          properties: {
            enabled: {
              type: 'boolean',
              description: 'Enable or remove pure pixel post-upscale block (no second KSampler).',
            },
            scaleBy: {
              type: 'number',
              description: 'Upscale multiplier (e.g. 1.5 for 1536x864 -> 2304x1296).',
            },
            upscaleMethod: {
              type: 'string',
              enum: ['lanczos', 'bicubic', 'bilinear', 'nearest-exact', 'area'],
            },
          },
          required: ['enabled'],
          additionalProperties: false,
        },
        preserveCustomBlocks: {
          type: 'boolean',
          description:
            'When applying presetId, set true to preserve compatible user-added post-processing blocks (e.g. image_pixel_upscale / detailer_face_refine) instead of replacing them.',
        },
        removeBlockIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Non-root block IDs to detach/remove from the active chain.',
        },
        autoFixGuardrails: {
          type: 'boolean',
          description: 'When true, automatically repairs BLOCK-level RX 9070 XT guardrail violations.',
        },
        noteZh: {
          type: 'string',
          description: 'Short human-readable Chinese summary of this block edit.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          applied: { type: 'boolean' },
          presetStatus: { type: 'string' },
          actionSummaryZh: { type: 'string' },
          changedBlockIds: { type: 'array', items: { type: 'string' } },
          removedBlockIds: { type: 'array', items: { type: 'string' } },
          preservedBlockIds: { type: 'array', items: { type: 'string' } },
          rejectedReasonZh: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          summary: { type: 'object' },
          submittedToQueue: { type: 'boolean' },
        },
        required: ['ok', 'applied', 'actionSummaryZh', 'changedBlockIds', 'rejectedReasonZh', 'summary', 'submittedToQueue'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        const changedIds = Array.isArray(value.changedBlockIds)
          ? (value.changedBlockIds as string[])
          : [];
        const removedIds = Array.isArray(value.removedBlockIds)
          ? (value.removedBlockIds as string[])
          : [];
        const injectedTriggers = Array.isArray(summary.injectedTriggers)
          ? (summary.injectedTriggers as string[])
          : [];
        const outputPrefixes = Array.isArray(summary.outputFilenamePrefixes)
          ? (summary.outputFilenamePrefixes as string[])
          : [];
        const baseW = Number(summary.baseWidth ?? 0);
        const baseH = Number(summary.baseHeight ?? 0);
        const outW = Number(summary.outputWidth ?? baseW);
        const outH = Number(summary.outputHeight ?? baseH);
        const resText =
          baseW > 0 && baseH > 0
            ? outW !== baseW || outH !== baseH
              ? `${baseW}x${baseH} -> ${outW}x${outH}`
              : `${baseW}x${baseH}`
            : 'auto';
        const presetTag =
          typeof value.presetStatus === 'string' && value.presetStatus !== 'not_requested'
            ? ` [preset=${value.presetStatus}]`
            : '';

        const lines = [
          `Patch ${value.applied === true ? 'applied' : 'rejected'}${presetTag}: ${sanitizeAngleBracketsForToolText(String(value.actionSummaryZh ?? ''))}`,
          `Changed Blocks (${changedIds.length}): ${changedIds.length > 0 ? changedIds.join(', ') : '(none — idempotent no-op)'}`,
          ...(removedIds.length > 0
            ? [
                `Removed Blocks (${removedIds.length}): ${removedIds.join(', ')} (可传 preserveCustomBlocks=true 保留自定义放大/精修积木，或用 pixelUpscale 重建)`,
              ]
            : []),
          `Arch: ${String(summary.arch ?? '')} | Tier: ${String(summary.tierLabelZh ?? '')} | Resolution: ${resText} | Steps: ${String(summary.steps ?? '')} | CFG: ${String(summary.cfg ?? '')} | Sampler: ${String(summary.samplerName ?? '')}/${String(summary.scheduler ?? '')} | Seed: ${String(summary.seed ?? '')} | Gate: ${String(summary.gateMode ?? '')}`,
          ...(outputPrefixes.length > 0 ? [`Output Filename Prefix: ${outputPrefixes.join(', ')}`] : []),
          `Compile: ${summary.compileOk === true ? 'PASS' : 'BLOCK'} — ${sanitizeAngleBracketsForToolText(String(summary.compileSummaryZh ?? ''))}`,
        ];
        if (typeof summary.positivePrompt === 'string' && summary.positivePrompt.trim()) {
          lines.push(
            `Positive Prompt (len=${summary.positivePrompt.length} chars, rawPromptIncluded=false): ${formatPromptPreviewForRender(summary.positivePrompt, 260)}`,
          );
        }
        if (injectedTriggers.length > 0) {
          const compiledPos = String(summary.compiledPositivePrompt ?? summary.positivePrompt ?? '');
          lines.push(
            `Injected LoRA Triggers (${injectedTriggers.length}): ${sanitizeAngleBracketsForToolText(injectedTriggers.join(', '))} -> Compiled Positive (len=${compiledPos.length} chars): ${formatPromptPreviewForRender(compiledPos, 260)}`,
          );
        }
        if (typeof summary.negativePrompt === 'string' && summary.negativePrompt.trim()) {
          lines.push(
            `Negative Prompt (len=${summary.negativePrompt.length} chars, rawPromptIncluded=false): ${formatPromptPreviewForRender(summary.negativePrompt, 180)}`,
          );
        }
        if (typeof value.rejectedReasonZh === 'string' && value.rejectedReasonZh) {
          lines.push(`Rejection: ${sanitizeAngleBracketsForToolText(value.rejectedReasonZh)}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        return {
          toolKind: 'workspace_patch',
          applied: value.applied === true,
          actionSummaryZh: value.actionSummaryZh ?? '',
          arch: summary.arch ?? 'krea2',
          tier: summary.tier ?? 'balanced_864p',
          gateMode: summary.gateMode ?? 'review_first',
          compileOk: summary.compileOk === true,
          changedBlockIds: Array.isArray(value.changedBlockIds) ? value.changedBlockIds : [],
          diagnosticsCount: Array.isArray(summary.diagnostics) ? summary.diagnostics.length : 0,
          promptPreview:
            typeof summary.positivePrompt === 'string'
              ? summary.positivePrompt.length > 110
                ? `${summary.positivePrompt.slice(0, 110).trimEnd()}…`
                : summary.positivePrompt
              : '',
          rejectedReasonZh: value.rejectedReasonZh ?? null,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      let working: ScratchWorkspaceAst = controller.getWorkspace();
      const changedIds = new Set<string>();
      const removedIds = new Set<string>();
      const preservedIds = new Set<string>();
      const actions: string[] = [];
      let presetStatus: 'newly_applied' | 'already_active' | 'not_found' | 'not_requested' =
        'not_requested';
      const preserveCustomBlocks = args.preserveCustomBlocks === true;

      // 1. Optional quick or custom style preset (preserves user's current gateMode — never silently enables auto_run)
      if (isQuickStylePresetId(args.presetId)) {
        const presetId = args.presetId as QuickStylePresetId;
        const targetTier = isHardwareTierId(args.tier)
          ? args.tier
          : QUICK_STYLE_PRESETS[presetId].defaultTier;
        const beforeSummary = summarizeWorkspaceForModel(working, compileWorkspaceAst(working));
        const cleanWsId = resolveBuiltInWorkspaceId(working.workspaceId);
        const expanded = buildPresetWorkspaceAst(presetId, {
          workspaceId: cleanWsId,
          gateMode: working.gateMode,
          tier: targetTier,
        });
        const expandedSummary = summarizeWorkspaceForModel(expanded, compileWorkspaceAst(expanded));
        const alreadySamePreset =
          working.workspaceId === cleanWsId &&
          working.title === expanded.title &&
          beforeSummary.arch === expandedSummary.arch &&
          beforeSummary.tier === expandedSummary.tier &&
          beforeSummary.positivePrompt === expandedSummary.positivePrompt &&
          beforeSummary.negativePrompt === expandedSummary.negativePrompt &&
          beforeSummary.upscaleFactor === expandedSummary.upscaleFactor &&
          JSON.stringify(beforeSummary.loraNames) === JSON.stringify(expandedSummary.loraNames);

        if (alreadySamePreset) {
          presetStatus = 'already_active';
          actions.push(`预设「${QUICK_STYLE_PRESETS[presetId].labelZh}」已处于当前激活状态（幂等无变更）`);
        } else {
          presetStatus = 'newly_applied';
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            working,
            expanded,
            preserveCustomBlocks,
          );
          working = diffed.workspace;
          for (const id of diffed.changedBlockIds) changedIds.add(id);
          for (const id of diffed.removedBlockIds) removedIds.add(id);
          for (const id of diffed.preservedBlockIds) preservedIds.add(id);
          actions.push(
            `展开预设「${QUICK_STYLE_PRESETS[presetId].labelZh}」${
              diffed.removedBlockIds.length > 0
                ? `（移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}）`
                : diffed.preservedBlockIds.length > 0
                  ? `（已保留附加积木: ${diffed.preservedBlockIds.join(', ')}）`
                  : ''
            }`,
          );
        }
      } else if (typeof args.presetId === 'string' && args.presetId.trim()) {
        const requestedPreset = args.presetId.trim();
        const customRecord = controller.presetLibrary
          ? await controller.presetLibrary.findPreset(requestedPreset)
          : null;
        throwIfAborted(exec.signal);
        if (!customRecord || !controller.presetLibrary) {
          const fallbackCompiled = compileWorkspaceAst(working);
          return {
            ok: false,
            applied: false,
            presetStatus: 'not_found',
            actionSummaryZh: `未找到预设模板「${requestedPreset}」`,
            changedBlockIds: [],
            removedBlockIds: [],
            preservedBlockIds: [],
            rejectedReasonZh: `未找到预设模板「${requestedPreset}」（可先调用 comfy_preset_manage action="list" 查看内置与自定义模板）。`,
            summary: summarizeWorkspaceForModel(working, fallbackCompiled),
            submittedToQueue: false,
          };
        }
        const beforeSummary = summarizeWorkspaceForModel(working, compileWorkspaceAst(working));
        const expanded = controller.presetLibrary.instantiateWorkspace(customRecord, {
          currentGateMode: working.gateMode,
          ...(isHardwareTierId(args.tier) ? { tierOverride: args.tier } : {}),
        });
        const expandedSummary = summarizeWorkspaceForModel(expanded, compileWorkspaceAst(expanded));
        const alreadySamePreset =
          working.blocks[working.rootHatId]?.params.presetId === customRecord.presetId &&
          beforeSummary.arch === expandedSummary.arch &&
          beforeSummary.tier === expandedSummary.tier &&
          beforeSummary.positivePrompt === expandedSummary.positivePrompt &&
          beforeSummary.negativePrompt === expandedSummary.negativePrompt &&
          beforeSummary.upscaleFactor === expandedSummary.upscaleFactor &&
          JSON.stringify(beforeSummary.loraNames) === JSON.stringify(expandedSummary.loraNames);

        if (alreadySamePreset) {
          presetStatus = 'already_active';
          actions.push(`自定义模板「${customRecord.labelZh}」已处于当前激活状态（幂等无变更）`);
        } else {
          presetStatus = 'newly_applied';
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            working,
            expanded,
            preserveCustomBlocks,
          );
          working = diffed.workspace;
          for (const id of diffed.changedBlockIds) changedIds.add(id);
          for (const id of diffed.removedBlockIds) removedIds.add(id);
          for (const id of diffed.preservedBlockIds) preservedIds.add(id);
          actions.push(
            `展开自定义模板「${customRecord.labelZh}」(${customRecord.presetId})${
              diffed.removedBlockIds.length > 0
                ? `（移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}）`
                : diffed.preservedBlockIds.length > 0
                  ? `（已保留附加积木: ${diffed.preservedBlockIds.join(', ')}）`
                  : ''
            }`,
          );
        }
      } else if (isHardwareTierId(args.tier)) {
        const beforeTier = resolveHardwareTierId(working.blocks[working.rootHatId]?.params.tier);
        working = applyHardwareTierToWorkspace(working, args.tier);
        if (beforeTier !== args.tier) {
          changedIds.add(working.rootHatId);
          if (working.blocks.latent_1) changedIds.add('latent_1');
          actions.push(`切换档位为「${HARDWARE_TIER_PRESETS[args.tier].labelZh}」`);
        } else {
          actions.push(`档位已为「${HARDWARE_TIER_PRESETS[args.tier].labelZh}」（幂等无变更）`);
        }
      }

      // 2. Optional block removals (never remove rootHatId)
      if (Array.isArray(args.removeBlockIds)) {
        const blocks: Record<string, ScratchBlockNode> = { ...working.blocks };
        for (const rawId of args.removeBlockIds) {
          if (typeof rawId !== 'string' || rawId === working.rootHatId || !blocks[rawId]) continue;
          const target = blocks[rawId]!;
          for (const node of Object.values(blocks)) {
            if (node.nextId === rawId) {
              const { nextId: _omit, ...rest } = node;
              blocks[node.id] = target.nextId ? { ...rest, nextId: target.nextId } : rest;
              changedIds.add(node.id);
            }
          }
          delete blocks[rawId];
          changedIds.add(rawId);
        }
        working = {
          ...working,
          blocks,
          detachedRootIds: working.detachedRootIds.filter((id) => Boolean(blocks[id])),
          updatedAt: new Date().toISOString(),
        };
        actions.push(`移除 ${args.removeBlockIds.length} 块积木`);
      }

      // 3. Optional LoRA addition with architecture isolation check
      if (args.addLora && typeof args.addLora === 'object' && !Array.isArray(args.addLora)) {
        const loraSpec = args.addLora as Record<string, unknown>;
        const loraName = typeof loraSpec.loraName === 'string' ? loraSpec.loraName.trim() : '';
        if (loraName) {
          const chainArch = inferWorkspaceChainArch(working);
          const loraArch: ModelArch =
            loraSpec.arch === 'krea2' || loraSpec.arch === 'illustrious'
              ? loraSpec.arch
              : chainArch === 'universal'
                ? 'krea2'
                : chainArch;
          const acceptedArch: readonly ModelArch[] =
            chainArch === 'universal' ? ['krea2', 'illustrious'] : [chainArch];
          if (!areArchitecturesCompatible(loraArch, acceptedArch, chainArch)) {
            const existingCompiled = compileWorkspaceAst(working);
            return {
              ok: false,
              applied: false,
              presetStatus,
              actionSummaryZh: '架构隔离拦截：拒绝跨架构挂载 LoRA',
              changedBlockIds: [],
              rejectedReasonZh: `架构隔离：${loraArch === 'illustrious' ? 'Illustrious (SDXL)' : 'Krea 2 Turbo'} LoRA 不可混入 ${chainArch === 'krea2' ? 'Krea 2' : 'Illustrious'} 积木链`,
              summary: summarizeWorkspaceForModel(working, existingCompiled),
              submittedToQueue: false,
            };
          }

          const chain = getOrderedActiveChain(working);
          const existingLora = chain.find((b) => b.kind === 'lora_stack_item');
          const blocks: Record<string, ScratchBlockNode> = { ...working.blocks };
          const triggers = Array.isArray(loraSpec.triggerWords)
            ? loraSpec.triggerWords.filter((t): t is string => typeof t === 'string')
            : [];

          if (existingLora && String(existingLora.params.loraName ?? '').trim() === '') {
            blocks[existingLora.id] = {
              ...existingLora,
              arch: loraArch,
              disabled: false,
              params: {
                ...existingLora.params,
                loraName,
                strengthModel:
                  typeof loraSpec.strengthModel === 'number' ? loraSpec.strengthModel : 0.8,
                strengthClip:
                  typeof loraSpec.strengthClip === 'number' ? loraSpec.strengthClip : 0.8,
                triggerWords: triggers,
                autoInjectTriggers: loraSpec.autoInjectTriggers !== false,
              },
            };
            changedIds.add(existingLora.id);
          } else {
            const anchor =
              [...chain].reverse().find((b) => b.kind === 'lora_stack_item') ??
              chain.find(
                (b) => b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
              ) ??
              blocks[working.rootHatId]!;
            const newId = generateUniqueBlockId(working, 'lora');
            const newNode: ScratchBlockNode = {
              id: newId,
              kind: 'lora_stack_item',
              category: BLOCK_CATALOG.lora_stack_item.category,
              arch: loraArch,
              params: {
                loraName,
                strengthModel:
                  typeof loraSpec.strengthModel === 'number' ? loraSpec.strengthModel : 0.8,
                strengthClip:
                  typeof loraSpec.strengthClip === 'number' ? loraSpec.strengthClip : 0.8,
                triggerWords: triggers,
                autoInjectTriggers: loraSpec.autoInjectTriggers !== false,
              },
              inputs: { model_in: anchor.id },
              ...(anchor.nextId ? { nextId: anchor.nextId } : {}),
            };
            blocks[anchor.id] = { ...anchor, nextId: newId };
            blocks[newId] = newNode;
            changedIds.add(newId);
          }
          working = { ...working, blocks, updatedAt: new Date().toISOString() };
          actions.push(`挂载 LoRA「${loraName}」`);
        }
      }

      // 4. Prompt & sampler edits
      const blocksCopy: Record<string, ScratchBlockNode> = { ...working.blocks };
      const activeChain = getOrderedActiveChain(working);
      const chainArch = inferWorkspaceChainArch(working);

      if (typeof args.positivePrompt === 'string') {
        const posNode = activeChain.find((b) => b.kind === 'prompt_positive');
        if (posNode) {
          const nextParams: Record<string, string | number | boolean | readonly string[]> = {
            ...posNode.params,
            text: args.positivePrompt,
          };
          if (chainArch === 'illustrious') {
            nextParams.tags = args.positivePrompt
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
          }
          blocksCopy[posNode.id] = { ...posNode, params: nextParams };
          changedIds.add(posNode.id);
          actions.push('更新正向提示词');
        }
      }

      if (typeof args.negativePrompt === 'string') {
        const negNode = activeChain.find((b) => b.kind === 'prompt_negative');
        if (negNode) {
          blocksCopy[negNode.id] = {
            ...negNode,
            params: { ...negNode.params, text: args.negativePrompt },
          };
          changedIds.add(negNode.id);
          actions.push('更新负向提示词');
        }
      }

      const samplerNode = activeChain.find((b) => b.kind === 'sampler_single_pass');
      if (
        samplerNode &&
        (typeof args.seed === 'number' || typeof args.steps === 'number' || typeof args.cfg === 'number')
      ) {
        const nextParams: Record<string, string | number | boolean | readonly string[]> = {
          ...samplerNode.params,
        };
        if (typeof args.seed === 'number' && Number.isFinite(args.seed)) {
          nextParams.seed = Math.max(1, Math.trunc(Math.abs(args.seed)));
          actions.push(`设定 Seed #${nextParams.seed}`);
        }
        if (typeof args.steps === 'number' && Number.isFinite(args.steps)) {
          nextParams.steps = Math.max(1, Math.min(60, Math.trunc(args.steps)));
          actions.push(`步数 ${nextParams.steps}`);
        }
        if (typeof args.cfg === 'number' && Number.isFinite(args.cfg)) {
          nextParams.cfg = args.cfg;
          actions.push(`CFG ${args.cfg}`);
        }
        blocksCopy[samplerNode.id] = { ...samplerNode, params: nextParams };
        changedIds.add(samplerNode.id);
      }

      // 4b. Optional Img2Img, ControlNet, and Face Detailer blocks
      if (args.img2img && typeof args.img2img === 'object') {
        const spec = asRecord(args.img2img);
        const imagePath = typeof spec.imagePath === 'string' ? spec.imagePath.trim() : '';
        if (imagePath) {
          const existingImg = Object.values(blocksCopy).find(
            (b) => b.kind === 'image_load_img2img' && !b.disabled,
          );
          const denoise =
            typeof spec.denoise === 'number' && Number.isFinite(spec.denoise)
              ? Math.max(0.05, Math.min(1, spec.denoise))
              : 0.62;
          const scaleToTierCanvas = spec.scaleToTierCanvas !== false;
          if (existingImg) {
            blocksCopy[existingImg.id] = {
              ...existingImg,
              params: {
                ...existingImg.params,
                imagePath,
                denoise,
                scaleToTierCanvas,
              },
            };
            changedIds.add(existingImg.id);
          } else {
            const vaeAnchor =
              activeChain.find((b) => b.kind === 'latent_canvas_size') ??
              activeChain.find((b) => b.kind === 'prompt_negative') ??
              activeChain.find((b) => b.kind === 'prompt_positive') ??
              blocksCopy[working.rootHatId]!;
            const modelLoader = activeChain.find(
              (b) => b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
            );
            const imgId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'img2img');
            blocksCopy[imgId] = {
              id: imgId,
              kind: 'image_load_img2img',
              category: 'image_io',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.image_load_img2img.defaultParams,
                imagePath,
                denoise,
                scaleToTierCanvas,
              },
              inputs: {
                ...(modelLoader ? { vae_in: modelLoader.id } : {}),
              },
              ...(vaeAnchor.nextId ? { nextId: vaeAnchor.nextId } : {}),
            };
            blocksCopy[vaeAnchor.id] = { ...vaeAnchor, nextId: imgId };
            const samp = Object.values(blocksCopy).find((b) => b.kind === 'sampler_single_pass');
            if (samp) {
              blocksCopy[samp.id] = {
                ...samp,
                inputs: { ...samp.inputs, latent_in: imgId },
              };
            }
            changedIds.add(imgId);
          }
          actions.push(`挂载图生图底图「${imagePath}」(denoise=${denoise})`);
        }
      }

      if (args.controlnet && typeof args.controlnet === 'object') {
        const spec = asRecord(args.controlnet);
        const imagePath = typeof spec.imagePath === 'string' ? spec.imagePath.trim() : '';
        if (imagePath) {
          const existingCn = Object.values(blocksCopy).find(
            (b) => b.kind === 'controlnet_guidance' && !b.disabled,
          );
          const defaultCnModel =
            chainArch === 'krea2'
              ? 'flux-krea-union-controlnet-fp8.safetensors'
              : 'controlnet-union-sdxl-promax.safetensors';
          const cnModel =
            typeof spec.controlNetName === 'string' && spec.controlNetName.trim()
              ? spec.controlNetName.trim()
              : defaultCnModel;
          const preprocessor =
            typeof spec.preprocessor === 'string' ? spec.preprocessor : 'canny_native';
          const strength =
            typeof spec.strength === 'number' && Number.isFinite(spec.strength)
              ? spec.strength
              : 0.85;
          const startPercent =
            typeof spec.startPercent === 'number' && Number.isFinite(spec.startPercent)
              ? spec.startPercent
              : 0.0;
          const endPercent =
            typeof spec.endPercent === 'number' && Number.isFinite(spec.endPercent)
              ? spec.endPercent
              : 0.85;

          if (existingCn) {
            blocksCopy[existingCn.id] = {
              ...existingCn,
              params: {
                ...existingCn.params,
                imagePath,
                controlNetName: cnModel,
                preprocessor,
                strength,
                startPercent,
                endPercent,
              },
            };
            changedIds.add(existingCn.id);
          } else {
            const posNode =
              Object.values(blocksCopy).find((b) => b.kind === 'prompt_positive' && !b.disabled) ??
              blocksCopy[working.rootHatId]!;
            const cnId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'controlnet');
            blocksCopy[cnId] = {
              id: cnId,
              kind: 'controlnet_guidance',
              category: 'conditioning',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.controlnet_guidance.defaultParams,
                imagePath,
                controlNetName: cnModel,
                preprocessor,
                strength,
                startPercent,
                endPercent,
              },
              inputs: {
                positive_in: posNode.id,
              },
              ...(posNode.nextId ? { nextId: posNode.nextId } : {}),
            };
            blocksCopy[posNode.id] = { ...posNode, nextId: cnId };
            const samp = Object.values(blocksCopy).find((b) => b.kind === 'sampler_single_pass');
            if (samp) {
              blocksCopy[samp.id] = {
                ...samp,
                inputs: { ...samp.inputs, positive_in: cnId },
              };
            }
            changedIds.add(cnId);
          }
          actions.push(`挂载 ControlNet 控图（${preprocessor}, 强度 ${strength}）`);
        }
      }

      if (args.faceDetailer && typeof args.faceDetailer === 'object') {
        const spec = asRecord(args.faceDetailer);
        const engineMode =
          typeof spec.engineMode === 'string' ? spec.engineMode : 'zero_sampler_enhance';
        const focusPreset =
          typeof spec.focusPreset === 'string' ? spec.focusPreset : 'portrait_upper_center';
        const denoise =
          typeof spec.denoise === 'number' && Number.isFinite(spec.denoise) ? spec.denoise : 0.35;
        const featherPx =
          typeof spec.featherPx === 'number' && Number.isFinite(spec.featherPx)
            ? Math.trunc(spec.featherPx)
            : 24;
        const existingDet = Object.values(blocksCopy).find(
          (b) => b.kind === 'detailer_face_refine' && !b.disabled,
        );
        if (existingDet) {
          blocksCopy[existingDet.id] = {
            ...existingDet,
            params: {
              ...existingDet.params,
              engineMode,
              focusPreset,
              denoise,
              featherPx,
            },
          };
          changedIds.add(existingDet.id);
        } else {
          const vaeNode = Object.values(blocksCopy).find(
            (b) => b.kind === 'vae_unified_codec' && !b.disabled,
          );
          if (vaeNode) {
            const detId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'detailer');
            const prevNextId = vaeNode.nextId;
            blocksCopy[detId] = {
              id: detId,
              kind: 'detailer_face_refine',
              category: 'image_io',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.detailer_face_refine.defaultParams,
                engineMode,
                focusPreset,
                denoise,
                featherPx,
                upscaleModelName:
                  chainArch === 'illustrious'
                    ? '4x-AnimeSharp.safetensors'
                    : '4x-UltraSharp.safetensors',
              },
              inputs: {
                image_in: vaeNode.id,
              },
              ...(prevNextId ? { nextId: prevNextId } : {}),
            };
            blocksCopy[vaeNode.id] = { ...vaeNode, nextId: detId };
            if (prevNextId && blocksCopy[prevNextId]) {
              const downstream = blocksCopy[prevNextId]!;
              blocksCopy[prevNextId] = {
                ...downstream,
                inputs: { ...downstream.inputs, image_in: detId },
              };
            }
            changedIds.add(detId);
          }
        }
        actions.push(`启用面部与焦点精修（${engineMode}）`);
      }

      if (args.pixelUpscale && typeof args.pixelUpscale === 'object') {
        const spec = asRecord(args.pixelUpscale);
        const enabled = spec.enabled !== false;
        const existingUpscale = Object.values(blocksCopy).find(
          (b) => b.kind === 'image_pixel_upscale',
        );
        if (!enabled) {
          if (existingUpscale) {
            const upstream = Object.values(blocksCopy).find(
              (b) => b.nextId === existingUpscale.id,
            );
            if (upstream) {
              const { nextId: _omit, ...rest } = upstream;
              blocksCopy[upstream.id] = existingUpscale.nextId
                ? { ...rest, nextId: existingUpscale.nextId }
                : rest;
              if (existingUpscale.nextId && blocksCopy[existingUpscale.nextId]) {
                const down = blocksCopy[existingUpscale.nextId]!;
                blocksCopy[down.id] = {
                  ...down,
                  inputs: { ...down.inputs, image_in: upstream.id },
                };
              }
            }
            delete blocksCopy[existingUpscale.id];
            removedIds.add(existingUpscale.id);
            changedIds.add(upstream?.id ?? working.rootHatId);
            actions.push('移除后期纯像素放大积木');
          }
        } else {
          const scaleBy =
            typeof spec.scaleBy === 'number' && Number.isFinite(spec.scaleBy)
              ? Math.max(1.1, Math.min(4, spec.scaleBy))
              : 1.5;
          const upscaleMethod =
            typeof spec.upscaleMethod === 'string' ? spec.upscaleMethod : 'lanczos';
          if (existingUpscale) {
            blocksCopy[existingUpscale.id] = {
              ...existingUpscale,
              disabled: false,
              params: {
                ...existingUpscale.params,
                upscaleFactor: scaleBy,
                scaleBy,
                upscaleMethod,
              },
            };
            changedIds.add(existingUpscale.id);
          } else {
            const saveNode = Object.values(blocksCopy).find(
              (b) => b.kind === 'image_output_stage',
            );
            const anchorNode = saveNode
              ? Object.values(blocksCopy).find((b) => b.nextId === saveNode.id)
              : Object.values(blocksCopy).find((b) => b.kind === 'vae_unified_codec');
            if (anchorNode) {
              const upId = blocksCopy.upscale_tier_auto
                ? generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'upscale')
                : 'upscale_tier_auto';
              const prevNextId = anchorNode.nextId;
              blocksCopy[upId] = {
                id: upId,
                kind: 'image_pixel_upscale',
                category: 'image_io',
                arch: 'universal',
                params: {
                  ...BLOCK_CATALOG.image_pixel_upscale.defaultParams,
                  upscaleFactor: scaleBy,
                  scaleBy,
                  upscaleMethod,
                },
                inputs: {
                  image_in: anchorNode.id,
                },
                ...(prevNextId ? { nextId: prevNextId } : {}),
              };
              blocksCopy[anchorNode.id] = { ...anchorNode, nextId: upId };
              if (prevNextId && blocksCopy[prevNextId]) {
                const downstream = blocksCopy[prevNextId]!;
                blocksCopy[prevNextId] = {
                  ...downstream,
                  inputs: { ...downstream.inputs, image_in: upId },
                };
              }
              changedIds.add(upId);
            }
          }
          actions.push(`启用后期纯像素放大（${scaleBy}x，零第二 KSampler）`);
        }
      }

      working = { ...working, blocks: blocksCopy, updatedAt: new Date().toISOString() };

      // 5. Optional automatic redline repair
      let preCompiled = compileWorkspaceAst(working);
      if (args.autoFixGuardrails === true && !preCompiled.ok) {
        const fixed = autoFixDiagnosticsOnAst(working, preCompiled);
        working = fixed.ast;
        for (const id of fixed.changedIds) changedIds.add(id);
        actions.push('自动修复硬件安全红线');
        preCompiled = compileWorkspaceAst(working);
      }

      const actionSummaryZh =
        typeof args.noteZh === 'string' && args.noteZh.trim()
          ? args.noteZh.trim()
          : actions.length > 0
            ? actions.join(' · ')
            : '更新积木画布状态';

      const compiled = controller.setWorkspace(working, {
        source: 'agent_tool',
        changedBlockIds: [...changedIds],
        actionSummaryZh,
      });

      return {
        ok: true,
        applied: true,
        presetStatus,
        actionSummaryZh,
        changedBlockIds: [...changedIds],
        removedBlockIds: [...removedIds],
        preservedBlockIds: [...preservedIds],
        rejectedReasonZh: null,
        summary: summarizeWorkspaceForModel(working, compiled),
        submittedToQueue: false,
      };
    },
  };

  const generateSubmitTool: ToolDefinition = {
    name: 'comfy_generate_submit',
    description:
      'Request image generation for the current Scratch workspace. In review_first mode (default), NEVER executes silently — highlights blocks and returns awaiting_user_approval. Only enqueues when the user explicitly switched the top bar to auto_run and all RX 9070 XT redlines pass.',
    parameters: {
      type: 'object',
      properties: {
        targetQueue: {
          type: 'string',
          enum: ['normal', 'idle'],
          description: 'Queue lane: normal (immediate serial concurrency=1) or idle (away-from-PC queue).',
        },
        seedOverride: {
          type: 'integer',
          description: 'Optional deterministic seed override.',
        },
        waitForCompletion: {
          type: 'boolean',
          description: 'When auto_run enqueues a normal job, wait until completion to return output image URLs.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          accepted: { type: 'boolean' },
          status: { type: 'string' },
          gateMode: { type: 'string' },
          messageZh: { type: 'string' },
          job: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          diagnostics: { type: 'array', items: { type: 'object' } },
        },
        required: ['ok', 'accepted', 'status', 'gateMode', 'messageZh', 'job', 'diagnostics'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const job = value.job ? asRecord(value.job) : null;
        const lines = [
          `Generate Submit Status: ${String(value.status ?? '')} (gateMode=${String(value.gateMode ?? '')})`,
          String(value.messageZh ?? ''),
        ];
        if (job) {
          lines.push(
            `Job ${String(job.jobId ?? '')} | Arch: ${String(job.arch ?? '')} | Tier: ${String(job.tier ?? '')} | Seed: ${String(job.seed ?? '')} | Status: ${String(job.status ?? '')}`,
          );
          if (Array.isArray(job.outputImageUrls) && job.outputImageUrls.length > 0) {
            lines.push(`Outputs: ${(job.outputImageUrls as string[]).join(', ')}`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const job = value.job ? asRecord(value.job) : null;
        return {
          toolKind: 'generate_submit',
          accepted: value.accepted === true,
          status: value.status ?? 'awaiting_user_approval',
          gateMode: value.gateMode ?? 'review_first',
          messageZh: value.messageZh ?? '',
          jobId: job?.jobId ?? null,
          arch: job?.arch ?? null,
          tier: job?.tier ?? null,
          seed: job?.seed ?? null,
          progressStep: job?.progressStep ?? 0,
          totalSteps: job?.totalSteps ?? 0,
          outputImageUrls: Array.isArray(job?.outputImageUrls) ? job.outputImageUrls : [],
          diagnosticsCount: Array.isArray(value.diagnostics) ? value.diagnostics.length : 0,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const workspace = controller.getWorkspace();
      const targetQueue: QueueLane = args.targetQueue === 'idle' ? 'idle' : 'normal';
      const seedOverride =
        typeof args.seedOverride === 'number' && Number.isFinite(args.seedOverride)
          ? Math.max(1, Math.trunc(Math.abs(args.seedOverride)))
          : undefined;

      // Hardcoded userApproved: false — Agent Tools are NEVER allowed to bypass review_first!
      const result = controller.queueScheduler.submitWorkspace({
        workspace,
        targetQueue,
        userApproved: false,
        ...(seedOverride !== undefined ? { seedOverride } : {}),
      });

      const diagnostics = result.compiled.diagnostics.map((d) => ({
        code: d.code,
        severity: d.severity,
        blockId: d.blockId ?? null,
        messageZh: stripDiagnosticEmoji(d.messageZh),
      }));

      if (!result.accepted) {
        if (result.status === 'awaiting_user_approval') {
          const chainIds = getOrderedActiveChain(workspace).map((b) => b.id);
          controller.setWorkspace(workspace, {
            source: 'agent_approval_request',
            changedBlockIds: chainIds,
            actionSummaryZh: '当前为「先审积木再跑」安全模式，请审阅高亮积木后手动点击「▶ 生成」',
            awaitingUserApproval: true,
          });
          return {
            ok: true,
            accepted: false,
            status: 'awaiting_user_approval',
            gateMode: workspace.gateMode,
            messageZh:
              '已按安全铁律暂停提交：当前处于「先审积木再跑」模式，已在画布高亮待审积木，请用户确认后点击「▶ 生成」。',
            job: null,
            diagnostics,
          };
        }

        return {
          ok: false,
          accepted: false,
          status: 'blocked_by_guardrails',
          gateMode: workspace.gateMode,
          messageZh: stripDiagnosticEmoji(result.compiled.summaryZh),
          job: null,
          diagnostics,
        };
      }

      let finalJob: QueueJobRecord = result.job;
      if (args.waitForCompletion === true && targetQueue === 'normal') {
        finalJob = await waitForJobSettlement(
          controller.queueScheduler,
          result.job.jobId,
          exec.signal,
          600_000,
        );
      }

      return {
        ok: finalJob.status !== 'failed' && finalJob.status !== 'deadlocked_terminated',
        accepted: true,
        status: finalJob.status,
        gateMode: workspace.gateMode,
        messageZh:
          finalJob.status === 'succeeded'
            ? `生图完成（Seed #${finalJob.seed}，已产出 ${finalJob.outputImageUrls.length} 张成图）`
            : targetQueue === 'idle'
              ? `已加入「离开电脑 · 闲时队列」（任务 ${finalJob.jobId}，Seed #${finalJob.seed}）`
              : `已进入串行队列执行（任务 ${finalJob.jobId}，Seed #${finalJob.seed}）`,
        job: serializeJobSummary(finalJob),
        diagnostics,
      };
    },
  };

  const queueControlTool: ToolDefinition = {
    name: 'comfy_queue_control',
    description:
      'Inspect serial queue and Watchdog status, trigger manual VRAM Auto-Purge (POST /free), toggle away-from-PC idle queue mode, cancel a job, or execute "换新 Seed 降档重试" after a silent deadlock (strictly forbids same Seed).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'purge_vram', 'set_idle_mode', 'cancel_job', 'retry_deadlock'],
          description: 'Queue or Watchdog control action.',
        },
        jobId: {
          type: 'string',
          description: 'Target job ID for cancel_job or retry_deadlock.',
        },
        seed: {
          type: 'integer',
          description: 'Optional replacement seed for retry_deadlock (cannot match forbidden deadlocked seed).',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional target hardware tier for retry_deadlock (defaults to one tier safer).',
        },
        awayModeEnabled: {
          type: 'boolean',
          description: 'Enable or disable away-from-PC idle queue mode.',
        },
        pauseOnUserReturn: {
          type: 'boolean',
          description: 'Pause subsequent idle queue items when user returns.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          messageZh: { type: 'string' },
          backendState: { type: 'string' },
          backendInfo: { type: 'object' },
          queueDepth: { type: 'integer' },
          idleQueueDepth: { type: 'integer' },
          purgeCount: { type: 'integer' },
          purgeAudit: { type: 'object' },
          purgeResult: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          idleState: { type: 'object' },
          jobs: { type: 'array', items: { type: 'object' } },
          recoveryOffers: { type: 'array', items: { type: 'object' } },
          retriedJob: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          status: { type: 'string' },
          awaitingUserApproval: { type: 'boolean' },
        },
        required: [
          'ok',
          'action',
          'messageZh',
          'backendState',
          'queueDepth',
          'idleQueueDepth',
          'purgeCount',
          'idleState',
          'jobs',
          'recoveryOffers',
          'retriedJob',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const audit = asRecord(value.purgeAudit);
        const manualCount = Number(audit.manualPurgeCount ?? 0);
        const autoCount = Number(audit.autoPurgeCount ?? 0);
        const lastReason =
          typeof audit.lastPurgeReason === 'string' && audit.lastPurgeReason
            ? audit.lastPurgeReason
            : 'none';
        const lastReclaimedText = bytesToMbText(
          audit.lastPurgeReclaimedVramBytes as number | null | undefined,
        );
        const lines = [
          `Queue Control (${String(value.action ?? '')}): ${sanitizeAngleBracketsForToolText(String(value.messageZh ?? ''))}`,
          `Backend: ${formatBackendTruthLine(value.backendInfo, String(value.backendState ?? ''))} | Queue: ${String(value.queueDepth ?? 0)} | Idle: ${String(value.idleQueueDepth ?? 0)}`,
          `Purges: total=${String(value.purgeCount ?? 0)} (manual=${manualCount}, auto_idle=${autoCount}, lastReason=${lastReason}${lastReclaimedText ? `, lastReclaimedVram=${lastReclaimedText}` : ''})`,
        ];
        return [
          {
            type: 'text',
            text: lines.join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const retried = value.retriedJob ? asRecord(value.retriedJob) : null;
        return {
          toolKind: 'queue_control',
          action: value.action ?? 'status',
          ok: value.ok === true,
          messageZh: value.messageZh ?? '',
          backendState: value.backendState ?? 'cold_stopped',
          queueDepth: value.queueDepth ?? 0,
          idleQueueDepth: value.idleQueueDepth ?? 0,
          recoveryOfferCount: Array.isArray(value.recoveryOffers) ? value.recoveryOffers.length : 0,
          retriedSeed: retried?.seed ?? null,
          retriedTier: retried?.tier ?? null,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = String(args.action ?? 'status');
      let ok = true;
      let messageZh = '已读取队列与 Watchdog 状态';
      let retriedJob: ReturnType<typeof serializeJobSummary> | null = null;
      let purgeResultRecord: Record<string, unknown> | null = null;
      let status: string | undefined;
      let awaitingUserApproval = false;

      if (action === 'purge_vram') {
        const purge = await controller.queueScheduler.purgeNow('manual');
        throwIfAborted(exec.signal);
        purgeResultRecord = { ...purge };
        if (purge.skippedColdBackend) {
          messageZh = '后端当前未启动（0MB 显存占用），无需卸载模型（释放 0.0 MB）';
        } else {
          const beforeMb = bytesToMbText(purge.vramFreeBeforeBytes);
          const afterMb = bytesToMbText(purge.vramFreeAfterBytes);
          const reclaimedMb = bytesToMbText(purge.reclaimedVramBytes);
          const pfReclaimedMb = bytesToMbText(purge.reclaimedPagefileBytes);
          const telemetryDetail =
            beforeMb && afterMb && reclaimedMb
              ? `显存空闲 ${beforeMb} -> ${afterMb}（释放 +${reclaimedMb}${pfReclaimedMb ? `，页文件释放 +${pfReclaimedMb}` : ''}）`
              : '后端未返回 /system_stats 显存字节统计';
          messageZh = `已执行 POST /free 释放显存与页文件缓存：${telemetryDetail}（累计 ${purge.purgeCount} 次：手动 ${purge.manualPurgeCount ?? 1} / 自动闲置 ${purge.autoPurgeCount ?? 0}）`;
        }
      } else if (action === 'set_idle_mode') {
        const updated = controller.queueScheduler.updateIdlePolicy({
          ...(typeof args.awayModeEnabled === 'boolean'
            ? { awayModeEnabled: args.awayModeEnabled }
            : {}),
          ...(typeof args.pauseOnUserReturn === 'boolean'
            ? { pauseOnUserReturn: args.pauseOnUserReturn }
            : {}),
        });
        messageZh = updated.awayModeEnabled
          ? '已开启「离开电脑 · 闲时队列」模式'
          : '已关闭「离开电脑 · 闲时队列」模式';
      } else if (action === 'cancel_job') {
        const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
        if (!jobId) {
          ok = false;
          messageZh = '取消任务失败：必须提供 jobId';
        } else {
          try {
            const cancelled = await controller.queueScheduler.cancelJob(jobId);
            ok = Boolean(cancelled);
            messageZh = cancelled ? `已取消任务 ${jobId}` : `未找到可取消的任务 ${jobId}`;
          } catch (err) {
            ok = false;
            messageZh = err instanceof Error ? err.message : `取消任务 ${jobId} 失败`;
          }
        }
      } else if (action === 'retry_deadlock') {
        const offers = controller.queueScheduler.getRecoveryOffersSnapshot();
        const jobId =
          typeof args.jobId === 'string' && args.jobId.trim()
            ? args.jobId.trim()
            : offers[0]?.jobId ?? '';
        if (!jobId) {
          ok = false;
          messageZh = '当前没有处于静默死锁待恢复状态的任务';
        } else {
          try {
            const currentWorkspace = controller.getWorkspace();
            // R1-08: Agent Tool NEVER hardcodes userApproved=true; must obey current canvas gateMode!
            const retryRes = controller.queueScheduler.retryDeadlockedJob(jobId, {
              ...(typeof args.seed === 'number' && Number.isFinite(args.seed)
                ? { seed: args.seed }
                : {}),
              ...(isHardwareTierId(args.tier) ? { tier: args.tier } : {}),
              currentGateMode: currentWorkspace.gateMode,
              userApproved: false,
            });
            if (retryRes.accepted) {
              status = 'enqueued';
              retriedJob = serializeJobSummary(retryRes.job);
              messageZh = `已使用新 Seed #${retryRes.job.seed}（${HARDWARE_TIER_PRESETS[retryRes.job.tier].labelZh}）重新安全入队`;
            } else if (retryRes.status === 'awaiting_user_approval') {
              ok = true;
              status = 'awaiting_user_approval';
              awaitingUserApproval = true;
              const previewWorkspace = retryRes.preparedWorkspace ?? currentWorkspace;
              const chainIds = getOrderedActiveChain(previewWorkspace).map((b) => b.id);
              controller.setWorkspace(previewWorkspace, {
                source: 'agent_approval_request',
                changedBlockIds: chainIds,
                actionSummaryZh:
                  '当前画布处于「先审积木再跑」模式：已准备换新 Seed 降档方案，请用户在画布或死锁恢复条亲自点击确认重试',
                awaitingUserApproval: true,
              });
              messageZh =
                '已按安全铁律暂停直接入队：当前处于「先审积木再跑」模式，已在画布准备换新 Seed 降档方案，请用户亲自点击确认后运行。';
            } else {
              ok = false;
              status = retryRes.status;
              messageZh = retryRes.compiled.summaryZh;
            }
          } catch (err) {
            ok = false;
            messageZh =
              err instanceof SameSeedForbiddenError
                ? err.message
                : err instanceof Error
                  ? err.message
                  : '死锁重试失败';
          }
        }
      }

      const backendInfo = await probeBackendTruth(controller, exec.signal);
      const purgeAudit = controller.queueScheduler.getPurgeAuditSnapshot();

      return {
        ok,
        action,
        messageZh,
        ...(status ? { status } : {}),
        ...(awaitingUserApproval ? { awaitingUserApproval: true } : {}),
        backendState: controller.processManager.state,
        backendInfo,
        queueDepth: controller.queueScheduler.getQueueDepth(),
        idleQueueDepth: controller.queueScheduler.getIdleQueueDepth(),
        purgeCount: purgeAudit.purgeCount,
        purgeAudit,
        purgeResult: purgeResultRecord,
        idleState: serializeIdleState(controller.queueScheduler.getIdlePolicyState()),
        jobs: controller.queueScheduler.getJobsSnapshot().slice(0, 12).map(serializeJobSummary),
        recoveryOffers: controller.queueScheduler
          .getRecoveryOffersSnapshot()
          .map(serializeOffer),
        retriedJob,
      };
    },
  };

  const loraSearchTool: ToolDefinition = {
    name: 'comfy_lora_search',
    description:
      'Search local ComfyUI-Shared LoRAs and probe domestic/overseas LoRA sources with proxy preflight notice. Pushes candidates for manual UI confirmation; NEVER performs silent downloads. For new or niche characters beyond the base model training cutoff (~2024), use comfy_lora_search with character aliases or trending to find a .safetensors LoRA for user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['search', 'trending'] },
        category: { type: 'string', enum: ['character', 'style', 'all'] },
        query: {
          type: 'string',
          description: 'Style, character, or LoRA keyword.',
        },
        arch: {
          type: 'string',
          enum: ['krea2', 'illustrious', 'universal'],
          description: 'Target base architecture filter.',
        },
        domesticOnly: {
          type: 'boolean',
          description: 'Restrict remote search to domestic sources (ModelScope / LiblibAI).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          query: { type: 'string' },
          arch: { type: 'string' },
          domesticOnly: { type: 'boolean' },
          backendMode: { type: 'string' },
          remoteStatus: { type: 'string' },
          searchedSources: { type: 'array', items: { type: 'string' } },
          sourceErrors: { type: 'array', items: { type: 'object' } },
          localScan: { type: 'object' },
          localMatches: { type: 'array', items: { type: 'string' } },
          candidateCount: { type: 'integer' },
          candidates: { type: 'array', items: { type: 'object' } },
          proxyProbe: { type: 'object' },
          confirmationRequired: { type: 'boolean' },
          downloadAuthorized: { type: 'boolean' },
          allowedExtension: { type: 'string' },
          messageZh: { type: 'string' },
        },
        required: [
          'ok',
          'query',
          'arch',
          'domesticOnly',
          'searchedSources',
          'localMatches',
          'candidateCount',
          'candidates',
          'proxyProbe',
          'confirmationRequired',
          'downloadAuthorized',
          'allowedExtension',
          'messageZh',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const matches = Array.isArray(value.localMatches) ? (value.localMatches as string[]) : [];
        const cands = Array.isArray(value.candidates)
          ? (value.candidates as Array<Record<string, unknown>>)
          : [];
        const localScan = asRecord(value.localScan);
        const sourceErrors = Array.isArray(value.sourceErrors)
          ? (value.sourceErrors as Array<Record<string, unknown>>)
          : [];
        const searchedSources = Array.isArray(value.searchedSources)
          ? (value.searchedSources as string[])
          : [];
        const remoteStatus = String(value.remoteStatus ?? (cands.length > 0 ? 'OK' : 'NO_MATCH'));
        const backendMode = String(value.backendMode ?? 'unknown');

        const topLines = cands.slice(0, 5).map((c) => {
          const triggers = Array.isArray(c.triggerWords)
            ? (c.triggerWords as string[]).slice(0, 3).join(', ')
            : '';
          const sizeMb =
            typeof c.sizeBytes === 'number' && c.sizeBytes > 0
              ? `${(c.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
              : '未知体积';
          return `- [${String(c.source ?? '')}] ${sanitizeAngleBracketsForToolText(String(c.title ?? ''))} (${String(c.baseModelLabel ?? c.arch ?? '')}, ${sizeMb}${triggers ? `, 触发词: ${sanitizeAngleBracketsForToolText(triggers)}` : ''})${c.incompatibleBase === true ? ' [底座不兼容警告]' : ''}`;
        });

        const localScanMeta =
          typeof localScan.sharedDir === 'string' && localScan.sharedDir
            ? ` [dir=${localScan.sharedDir}, dirExists=${String(localScan.directoryExists === true)}, lorasDirExists=${String(localScan.lorasDirExists === true)}, totalFiles=${String(localScan.totalSafetensorsFiles ?? 0)}]`
            : '';

        const lines = [
          `LoRA Search "${sanitizeAngleBracketsForToolText(String(value.query ?? ''))}" (arch=${String(value.arch ?? 'universal')}, domesticOnly=${String(value.domesticOnly === true)}, backendMode=${backendMode}, remoteStatus=${remoteStatus})`,
          `Local .safetensors matches: ${matches.length > 0 ? matches.join(', ') : '(none)'}${localScanMeta}`,
          `Remote .safetensors candidates pushed to UI drawer: ${cands.length} [status=${remoteStatus}, searchedSources=${searchedSources.length > 0 ? searchedSources.join(',') : 'none'}]`,
          ...topLines,
        ];
        if (sourceErrors.length > 0) {
          lines.push(
            `Source Transport Errors: ${sourceErrors
              .map((e) => `[${String(e.source ?? '')}] ${sanitizeAngleBracketsForToolText(String(e.message ?? ''))}`)
              .join('; ')}`,
          );
        }
        lines.push(sanitizeAngleBracketsForToolText(String(value.messageZh ?? '')));

        return [
          {
            type: 'text',
            text: lines.join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const probe = asRecord(value.proxyProbe);
        return {
          toolKind: 'lora_search',
          query: value.query ?? '',
          arch: value.arch ?? 'universal',
          domesticOnly: value.domesticOnly === true,
          localMatchCount: Array.isArray(value.localMatches) ? value.localMatches.length : 0,
          candidateCount: typeof value.candidateCount === 'number' ? value.candidateCount : 0,
          requiresProxyNotice: probe.requiresProxyNotice === true,
          proxyNoticeZh: typeof probe.noticeZh === 'string' ? probe.noticeZh : '',
          confirmationRequired: true,
          downloadAuthorized: false,
          messageZh: value.messageZh ?? '',
        };
      },
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const arch: ModelArch =
        args.arch === 'krea2' || args.arch === 'illustrious' ? args.arch : 'universal';
      const domesticOnly = args.domesticOnly === true;

      if (controller.loraHub) {
        if (args.mode === 'trending' || !query) {
          const category = args.category === 'character' || args.category === 'style' ? args.category : 'all';
          const feed = await controller.loraHub.getTrendingFeed({ arch, domesticOnly, category, signal: exec.signal });
          throwIfAborted(exec.signal);
          const proxyProbe = { requiresProxyNotice: feed.proxyRequiredNotice, probedAt: feed.cachedAt,
            domesticReachable: feed.searchedSources.some(s => s === 'modelscope' || s === 'liblib'),
            overseasReachable: feed.searchedSources.some(s => s === 'civitai' || s === 'huggingface'),
            domesticOnlyFallbackAvailable: true,
            ...(feed.proxyRequiredNotice ? { noticeZh: '连接 Civitai / HuggingFace 需要开启代理：可在插件设置填写 proxyUrl，或改用仅国内源（ModelScope / LiblibAI）。' } : {}) };
          const payload = { ...feed, query, domesticOnly, proxyProbe, origin: 'agent_tool',
            searchedAt: feed.cachedAt, localMatches: [],
            sourceErrors: Object.entries(feed.sourceErrors).map(([source, message]) => ({ source, message })) };
          controller.broadcastSse('lora_candidates', payload);
          return { ...payload, ok: true, candidates: controller.loraHub.sanitizeCandidatesForAgent(feed.candidates),
            candidateCount: feed.candidates.length, confirmationRequired: true, downloadAuthorized: false,
            allowedExtension: '.safetensors', messageZh: '热门榜单已查询，下载需用户确认。' };
        }
        const searchResult = await controller.loraHub.search({
          query,
          arch,
          domesticOnly,
          origin: 'agent_tool',
          signal: exec.signal,
        });
        throwIfAborted(exec.signal);

        // Push full cards WITH cryptographic UI confirmation tokens strictly over authenticated SSE
        controller.broadcastSse('lora_candidates', searchResult);

        // Strip confirmationToken before returning to LLM — Agent Tool has ZERO download authority
        const sanitizedCandidates = controller.loraHub.sanitizeCandidatesForAgent(
          searchResult.candidates,
        );
        const remoteStatus: LoraRemoteSearchStatus =
          searchResult.remoteStatus ??
          (sanitizedCandidates.length > 0
            ? 'OK'
            : searchResult.searchedSources.length === 0
              ? 'UNREACHABLE'
              : 'NO_MATCH');
        const backendMode =
          searchResult.backendMode ??
          (controller.settings.simulatorMode === 'rx9070xt_twin'
            ? 'rx9070xt_twin'
            : 'real_comfyui');
        const errBrief = searchResult.sourceErrors
          .map((e) => `${e.source}: ${e.message}`)
          .join('; ');

        let messageZh: string;
        if (remoteStatus === 'UNREACHABLE') {
          messageZh = `远程 LoRA 源连接阻断 (UNREACHABLE)：所有目标检索源网络/TLS 探测失败（${errBrief || 'transport_error'}），当前 0 条在线候选属于网络传输故障而非库内无匹配！本地扫描目录 ${searchResult.localScan?.sharedDir ?? controller.settings.comfySharedDir}（目录存在=${String(searchResult.localScan?.directoryExists === true)}，匹配 ${searchResult.localMatches.length} 个）。`;
        } else if (remoteStatus === 'PARTIAL_ERROR') {
          messageZh = `部分远程源异常 (PARTIAL_ERROR: ${errBrief})；本地匹配 ${searchResult.localMatches.length} 个、可用远程源推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端抽屉，需人工确认封面后才下载。`;
        } else if (searchResult.proxyProbe.requiresProxyNotice) {
          messageZh = `本地匹配 ${searchResult.localMatches.length} 个（目录存在=${String(searchResult.localScan?.directoryExists === true)}）、国内源推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端确认抽屉（状态=${remoteStatus}）；海外源需开启代理或一键切换仅搜国内源，严禁静默下载。`;
        } else {
          messageZh = `本地匹配 ${searchResult.localMatches.length} 个（目录存在=${String(searchResult.localScan?.directoryExists === true)}）、远程推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端抽屉（状态=${remoteStatus}）；请用户在 UI 核对封面、底座与触发词后手动确认下载。`;
        }

        return {
          ok: true,
          query,
          arch,
          domesticOnly,
          backendMode,
          remoteStatus,
          searchedSources: [...searchResult.searchedSources],
          sourceErrors: [...searchResult.sourceErrors],
          localScan: searchResult.localScan ?? {
            sharedDir: controller.settings.comfySharedDir,
            lorasDir: `${controller.settings.comfySharedDir}\\models\\loras`,
            directoryExists: false,
            lorasDirExists: false,
            totalSafetensorsFiles: searchResult.localMatches.length,
            matchedCount: searchResult.localMatches.length,
          },
          localMatches: [...searchResult.localMatches],
          candidateCount: sanitizedCandidates.length,
          candidates: sanitizedCandidates,
          proxyProbe: searchResult.proxyProbe,
          confirmationRequired: true,
          downloadAuthorized: false,
          allowedExtension: '.safetensors',
          messageZh,
        };
      }

      const sharedDir = await resolveEffectiveSharedDirForTools(controller);
      const warm =
        controller.processManager.state === 'ready_idle' ||
        controller.processManager.state === 'executing';
      const catalog = await controller.comfyClient.discoverModels(sharedDir, {
        queryObjectInfo: warm,
      });
      throwIfAborted(exec.signal);

      const safetensorsOnly = catalog.loras.filter((name) =>
        name.toLowerCase().endsWith('.safetensors'),
      );
      const needle = query.toLowerCase();
      const localMatches = safetensorsOnly.filter((name) => {
        const lower = name.toLowerCase();
        if (arch !== 'universal' && !lower.includes(arch) && (lower.includes('krea2') || lower.includes('illustrious'))) {
          return false;
        }
        return !needle || lower.includes(needle);
      });
      const fallbackLocalScan: LoraLocalScanStats = {
        sharedDir: catalog.sharedRoot,
        lorasDir: `${catalog.sharedRoot}\\models\\loras`,
        directoryExists: catalog.directoryExists,
        lorasDirExists: catalog.directoryExists,
        totalSafetensorsFiles: safetensorsOnly.length,
        matchedCount: localMatches.length,
      };
      const backendMode: 'rx9070xt_twin' | 'real_comfyui' =
        controller.settings.simulatorMode === 'rx9070xt_twin' ? 'rx9070xt_twin' : 'real_comfyui';

      const hasProxy = controller.settings.proxyUrl.trim().length > 0;
      const requiresProxyNotice = !domesticOnly && !hasProxy;
      const proxyProbe: ProxyProbeStatus = {
        probedAt: new Date().toISOString(),
        domesticReachable: true,
        overseasReachable: hasProxy,
        requiresProxyNotice,
        domesticOnlyFallbackAvailable: true,
        ...(requiresProxyNotice
          ? {
              noticeZh:
                '连接 Civitai / HuggingFace 需要开启代理（可在插件设置填入 proxyUrl），或一键切换「仅搜国内源（ModelScope / LiblibAI）」。',
            }
          : {}),
      };

      controller.broadcastSse('lora_candidates', {
        query,
        arch,
        domesticOnly,
        searchedSources: [],
        localMatches,
        candidates: [],
        proxyProbe,
        sourceErrors: [],
        searchedAt: new Date().toISOString(),
        origin: 'agent_tool',
      });

      return {
        ok: true,
        query,
        arch,
        domesticOnly,
        backendMode,
        remoteStatus: 'NO_MATCH',
        searchedSources: [],
        sourceErrors: [],
        localScan: fallbackLocalScan,
        localMatches,
        candidateCount: 0,
        candidates: [],
        proxyProbe,
        confirmationRequired: true,
        downloadAuthorized: false,
        allowedExtension: '.safetensors',
        messageZh: requiresProxyNotice
          ? `本地匹配 ${localMatches.length} 个 .safetensors LoRA（目录存在=${String(catalog.directoryExists)}）；检索海外源前需开启代理或切换国内源，且线上下载始终强制封面人工确认。`
          : `本地匹配 ${localMatches.length} 个 .safetensors LoRA（目录存在=${String(catalog.directoryExists)}）；候选结果已同步前端抽屉，线上下载始终需用户点击封面确认。`,
      };
    },
  };

  const trainPrepareTool: ToolDefinition = {
    name: 'comfy_train_prepare',
    description:
      'Prepare a cloud-first ai-toolkit LoRA training draft, itemized cloud cost estimate, RX 9070 XT 15.92GB VRAM + 8.7GB pagefile risk precheck, and push to the manual curation/approval drawer. NEVER starts training silently (even in auto_run mode).',
    parameters: {
      type: 'object',
      properties: {
        baseArch: {
          type: 'string',
          enum: ['krea2', 'illustrious'],
          description: 'Target training architecture.',
        },
        triggerWord: {
          type: 'string',
          description: 'Unique LoRA trigger token.',
        },
        approvedImageCount: {
          type: 'integer',
          description: 'Target number of curated dataset images (recommended 20~40).',
        },
        targetMode: {
          type: 'string',
          enum: ['cloud_ai_toolkit', 'local_rocm_reserved'],
          description: 'Defaults to cloud_ai_toolkit.',
        },
        cloudProviderId: {
          type: 'string',
          enum: ['runpod', 'autodl', 'modal', 'custom_worker'],
          description: 'Cloud ai-toolkit GPU provider (defaults to runpod).',
        },
        steps: {
          type: 'integer',
          description: 'Training steps (e.g. 1200 for Krea 2, 1600 for Illustrious).',
        },
        loraRank: {
          type: 'integer',
          description: 'LoRA rank (e.g. 16 or 32).',
        },
        datasetDir: {
          type: 'string',
          description: 'Optional dataset directory hint.',
        },
      },
      required: ['baseArch', 'triggerWord'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          started: { type: 'boolean' },
          requiresManualApproval: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          sessionId: { type: 'string' },
          ticket: { type: 'object' },
          aiToolkitYaml: { type: 'string' },
          messageZh: { type: 'string' },
        },
        required: ['ok', 'started', 'requiresManualApproval', 'ticket', 'aiToolkitYaml', 'messageZh'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const ticket = asRecord(value.ticket);
        return [
          {
            type: 'text',
            text: [
              `Training Draft Prepared (requiresManualApproval=true, autoRunExemptBlocked=true, started=false)`,
              `Session: ${String(value.sessionId ?? '')} | Ticket: ${String(ticket.ticketId ?? '')} | Arch: ${String(ticket.baseArch ?? '')} | Mode: ${String(ticket.targetMode ?? '')}`,
              String(value.messageZh ?? ''),
            ].join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const ticket = asRecord(value.ticket);
        const cost = asRecord(ticket.cloudCostEstimate);
        const localRisk = asRecord(ticket.localRiskPrecheck);
        return {
          toolKind: 'train_prepare',
          sessionId: value.sessionId ?? '',
          ticketId: ticket.ticketId ?? '',
          baseArch: ticket.baseArch ?? 'krea2',
          triggerWord: ticket.triggerWord ?? '',
          targetMode: ticket.targetMode ?? 'cloud_ai_toolkit',
          providerName: cost.providerName ?? '',
          approvedImageCount: ticket.approvedImageCount ?? 24,
          estimatedMinutes: ticket.estimatedMinutes ?? 25,
          estimatedAmount: cost.estimatedAmount ?? 0,
          currency: cost.currency ?? 'USD',
          highOomRisk: localRisk.highOomRisk === true,
          requiresManualApproval: true,
          autoRunExemptBlocked: true,
          started: false,
          messageZh: value.messageZh ?? '',
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const baseArch: Exclude<ModelArch, 'universal'> =
        args.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
      const triggerWord =
        typeof args.triggerWord === 'string' && args.triggerWord.trim()
          ? args.triggerWord.trim()
          : 'custom_style';
      const targetMode: TrainingTargetMode =
        args.targetMode === 'local_rocm_reserved' ? 'local_rocm_reserved' : 'cloud_ai_toolkit';
      const cloudProviderId =
        args.cloudProviderId === 'autodl' ||
        args.cloudProviderId === 'modal' ||
        args.cloudProviderId === 'custom_worker'
          ? args.cloudProviderId
          : 'runpod';
      const approvedImageCount =
        typeof args.approvedImageCount === 'number' && Number.isFinite(args.approvedImageCount)
          ? Math.max(1, Math.trunc(args.approvedImageCount))
          : 24;
      const steps =
        typeof args.steps === 'number' && Number.isFinite(args.steps)
          ? Math.max(100, Math.min(10_000, Math.trunc(args.steps)))
          : baseArch === 'krea2'
            ? 1200
            : 1600;
      const loraRank =
        typeof args.loraRank === 'number' && Number.isFinite(args.loraRank)
          ? Math.max(4, Math.min(128, Math.trunc(args.loraRank)))
          : 16;
      const datasetDir =
        typeof args.datasetDir === 'string' && args.datasetDir.trim()
          ? args.datasetDir.trim()
          : undefined;

      if (controller.trainerHub) {
        const prepared = controller.trainerHub.prepareDraftFromTool({
          baseArch,
          triggerWord,
          approvedImageCount,
          targetMode,
          cloudProviderId,
          steps,
          loraRank,
          ...(datasetDir ? { datasetDir } : {}),
        });
        return {
          ok: true,
          started: false,
          requiresManualApproval: true,
          autoRunExemptBlocked: true,
          sessionId: prepared.session.sessionId,
          ticket: prepared.redactedTicket,
          aiToolkitYaml: prepared.aiToolkitYaml,
          messageZh: prepared.messageZh,
        };
      }

      // Fallback when minimal tests invoke tools without wiring TrainerHub
      const { estimatedMinutes, cloudCostEstimate } = estimateCloudTrainingCost({
        baseArch,
        providerId: cloudProviderId,
        approvedImageCount,
        steps,
        loraRank,
      });
      const localRiskPrecheck = evaluateLocalHardwareRiskPrecheck({
        baseArch,
        loraRank,
      });
      const ticket: TrainingApprovalTicket = {
        ticketId: `train-${Date.now().toString(36)}`,
        triggerWord,
        targetMode,
        baseArch,
        approvedImageCount,
        steps,
        loraRank,
        estimatedMinutes,
        cloudCostEstimate,
        localRiskPrecheck,
        requiresManualApproval: true,
        autoRunExemptBlocked: true,
      };
      const aiToolkitYaml = buildAiToolkitYamlConfig({
        baseArch,
        triggerWord,
        datasetDir: datasetDir ?? `${controller.settings.comfySharedDir}\\datasets\\${triggerWord}`,
        steps,
        loraRank,
        learningRate: baseArch === 'krea2' ? 0.0001 : 0.00015,
        providerId: cloudProviderId,
      });

      controller.broadcastSse('training_status', {
        status: 'awaiting_manual_approval',
        ticket,
        aiToolkitYaml,
      });

      return {
        ok: true,
        started: false,
        requiresManualApproval: true,
        autoRunExemptBlocked: true,
        sessionId: '',
        ticket,
        aiToolkitYaml,
        messageZh: `已生成 ${baseArch === 'krea2' ? 'Krea 2' : 'Illustrious'} 云端 ai-toolkit 训练审批单（预计 ${estimatedMinutes} 分钟 / ${cloudCostEstimate.currency === 'CNY' ? `¥${cloudCostEstimate.estimatedAmount}` : `$${cloudCostEstimate.estimatedAmount}`}），未自动启动，需用户在图集网格确认并点击审批。`,
      };
    },
  };

  const serializeCustomPresetSummary = (item: CustomStylePresetRecord) => ({
    presetId: item.presetId,
    labelZh: item.labelZh,
    summaryZh: item.summaryZh,
    arch: item.arch,
    defaultTier: item.defaultTier,
    loraNames: [...item.loraNames],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  });

  const buildBuiltInPresetsSummary = () =>
    (Object.keys(QUICK_STYLE_PRESETS) as QuickStylePresetId[]).map((presetId) => {
      const item = QUICK_STYLE_PRESETS[presetId];
      return {
        presetId,
        labelZh: item.labelZh,
        summaryZh: item.summaryZh,
        arch: item.arch,
        defaultTier: item.defaultTier,
        protectedBuiltIn: true,
      };
    });

  const presetManageTool: ToolDefinition = {
    name: 'comfy_preset_manage',
    description:
      'List, save, apply, or delete persistent custom Scratch workflow templates stored in ComfyUI-Shared/templates/custom-presets.json. Built-in presets remain protected. Saving or applying a template NEVER flips gateMode to auto_run and NEVER starts image generation.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'save', 'apply', 'delete'],
          description:
            'Template library action: list all built-in and custom templates, save current Scratch canvas as a custom card, apply a template to the canvas, or delete a custom template.',
        },
        presetId: {
          type: 'string',
          description:
            'Target preset ID or Chinese title (required for apply/delete; optional when updating a specific custom_* preset on save).',
        },
        labelZh: {
          type: 'string',
          description:
            'Human-readable Chinese card title when action="save" (e.g., "雨夜霓虹电影光 · Krea2").',
        },
        summaryZh: {
          type: 'string',
          description:
            'Optional subtitle shown on the template card when action="save". Auto-generated from arch/tier/steps/LoRA if omitted.',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional safety tier override when action="apply".',
        },
        preserveCustomBlocks: {
          type: 'boolean',
          description:
            'Optional when action="apply": set true to keep user-added post-processing blocks (e.g. image_pixel_upscale / detailer_face_refine) on the newly applied preset.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          messageZh: { type: 'string' },
          activePresetId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          changedBlockIds: { type: 'array', items: { type: 'string' } },
          removedBlockIds: { type: 'array', items: { type: 'string' } },
          preservedBlockIds: { type: 'array', items: { type: 'string' } },
          builtInPresets: { type: 'array', items: { type: 'object' } },
          customPresets: { type: 'array', items: { type: 'object' } },
          savedPreset: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          deletedPresetId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          submittedToQueue: { type: 'boolean' },
        },
        required: [
          'ok',
          'action',
          'messageZh',
          'activePresetId',
          'builtInPresets',
          'customPresets',
          'savedPreset',
          'deletedPresetId',
          'submittedToQueue',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const builtIns = Array.isArray(value.builtInPresets) ? value.builtInPresets : [];
        const customs = Array.isArray(value.customPresets) ? value.customPresets : [];
        const removedIds = Array.isArray(value.removedBlockIds)
          ? (value.removedBlockIds as string[])
          : [];
        const preservedIds = Array.isArray(value.preservedBlockIds)
          ? (value.preservedBlockIds as string[])
          : [];
        const lines: string[] = [
          `Preset Library [${String(value.action ?? '')}] (${value.ok === true ? 'OK' : 'REJECTED'}): ${sanitizeAngleBracketsForToolText(String(value.messageZh ?? ''))}`,
          `Active Preset: ${typeof value.activePresetId === 'string' && value.activePresetId ? value.activePresetId : '(none / customized)'} | Built-in: ${builtIns.length} | Custom: ${customs.length}`,
          ...(removedIds.length > 0
            ? [
                `Removed Blocks (${removedIds.length}): ${removedIds.join(', ')} (可传 preserveCustomBlocks=true 保留自定义放大/精修积木)`,
              ]
            : []),
          ...(preservedIds.length > 0
            ? [`Preserved Custom Blocks (${preservedIds.length}): ${preservedIds.join(', ')}`]
            : []),
        ];
        for (const rawItem of builtIns) {
          const p = asRecord(rawItem);
          lines.push(
            `  [Built-in] ${String(p.presetId ?? '')} — ${sanitizeAngleBracketsForToolText(String(p.labelZh ?? ''))} (${String(p.arch ?? '')}, ${String(p.defaultTier ?? '')})`,
          );
        }
        for (const rawItem of customs) {
          const p = asRecord(rawItem);
          const loras = Array.isArray(p.loraNames) && p.loraNames.length > 0 ? ` | LoRA=${(p.loraNames as string[]).join(',')}` : '';
          lines.push(
            `  [Custom] ${String(p.presetId ?? '')} — ${sanitizeAngleBracketsForToolText(String(p.labelZh ?? ''))} (${String(p.arch ?? '')}, ${String(p.defaultTier ?? '')}${loras}) :: ${sanitizeAngleBracketsForToolText(String(p.summaryZh ?? ''))}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const saved = asRecord(value.savedPreset);
        const customs = Array.isArray(value.customPresets) ? value.customPresets : [];
        return {
          toolKind: 'preset_manage',
          ok: value.ok === true,
          applied: value.ok === true,
          action: value.action ?? 'list',
          messageZh: value.messageZh ?? '',
          activePresetId: value.activePresetId ?? null,
          customCount: customs.length,
          ...(typeof saved.arch === 'string' ? { arch: saved.arch } : {}),
          ...(typeof saved.defaultTier === 'string' ? { tier: saved.defaultTier } : {}),
        };
      },
    },
    isConcurrencySafe: (rawArgs) => asRecord(rawArgs).action === 'list',
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action : 'list';
      const builtInPresets = buildBuiltInPresetsSummary();
      const readActivePresetId = (ws: ScratchWorkspaceAst): string | null => {
        const raw = ws.blocks[ws.rootHatId]?.params.presetId;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
      };

      if (!controller.presetLibrary) {
        return {
          ok: false,
          action,
          messageZh: '当前宿主未挂载 PresetLibrary，无法管理持久化自定义模板。',
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: [],
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      }

      try {
        if (action === 'list') {
          const list = await controller.presetLibrary.listPresets();
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action: 'list',
            messageZh: `已读取 ${builtInPresets.length} 个官方预设与 ${list.length} 个自定义模板。`,
            activePresetId: readActivePresetId(controller.getWorkspace()),
            builtInPresets,
            customPresets: list.map(serializeCustomPresetSummary),
            savedPreset: null,
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'save') {
          const labelZh = typeof args.labelZh === 'string' ? args.labelZh : '';
          const summaryZh = typeof args.summaryZh === 'string' ? args.summaryZh : undefined;
          const presetId = typeof args.presetId === 'string' ? args.presetId : undefined;
          const currentWs = controller.getWorkspace();
          const saved = await controller.presetLibrary.savePreset({
            workspace: currentWs,
            labelZh,
            ...(summaryZh !== undefined ? { summaryZh } : {}),
            ...(presetId !== undefined ? { presetId } : {}),
          });
          throwIfAborted(exec.signal);

          const rootHat = currentWs.blocks[currentWs.rootHatId];
          const stampedWs: ScratchWorkspaceAst = rootHat
            ? {
                ...currentWs,
                title: saved.preset.labelZh,
                blocks: {
                  ...currentWs.blocks,
                  [currentWs.rootHatId]: {
                    ...rootHat,
                    params: {
                      ...rootHat.params,
                      presetId: saved.preset.presetId,
                    },
                  },
                },
                updatedAt: new Date().toISOString(),
              }
            : currentWs;

          controller.broadcastSse('presets_updated', {
            customPresets: saved.allPresets,
          });
          controller.setWorkspace(stampedWs, {
            source: 'agent_tool',
            changedBlockIds: [currentWs.rootHatId],
            actionSummaryZh: `${saved.created ? '保存新自定义模板' : '更新自定义模板'}「${saved.preset.labelZh}」`,
          });

          return {
            ok: true,
            action: 'save',
            messageZh: `已${saved.created ? '保存新' : '更新'}自定义模板「${saved.preset.labelZh}」（ID: ${saved.preset.presetId}），工作台顶部模板栏已同步出现该卡片。`,
            activePresetId: saved.preset.presetId,
            builtInPresets,
            customPresets: saved.allPresets.map(serializeCustomPresetSummary),
            savedPreset: serializeCustomPresetSummary(saved.preset),
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'apply') {
          const target = typeof args.presetId === 'string' ? args.presetId.trim() : '';
          if (!target) {
            const list = await controller.presetLibrary.listPresets();
            return {
              ok: false,
              action: 'apply',
              messageZh: '请通过 presetId 指定要展开的模板 ID 或中文标题。',
              activePresetId: readActivePresetId(controller.getWorkspace()),
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const currentWs = controller.getWorkspace();
          const tierOverride = isHardwareTierId(args.tier) ? args.tier : undefined;
          const preserveCustomBlocks = args.preserveCustomBlocks === true;

          if (isQuickStylePresetId(target)) {
            const builtInMeta = QUICK_STYLE_PRESETS[target];
            const cleanWsId = resolveBuiltInWorkspaceId(currentWs.workspaceId);
            const rawExpanded = buildPresetWorkspaceAst(target, {
              workspaceId: cleanWsId,
              gateMode: currentWs.gateMode,
              tier: tierOverride ?? builtInMeta.defaultTier,
            });
            const diffed = applyPresetWithDiffAndOptionalPreservation(
              currentWs,
              rawExpanded,
              preserveCustomBlocks,
            );
            controller.setWorkspace(diffed.workspace, {
              source: 'agent_tool',
              changedBlockIds: diffed.changedBlockIds,
              actionSummaryZh: `切换至内置预设「${builtInMeta.labelZh}」`,
            });
            const list = await controller.presetLibrary.listPresets();
            const removedNote =
              diffed.removedBlockIds.length > 0
                ? `；已移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}`
                : diffed.preservedBlockIds.length > 0
                  ? `；已保留附加积木: ${diffed.preservedBlockIds.join(', ')}`
                  : '';
            return {
              ok: true,
              action: 'apply',
              messageZh: `已展开内置预设「${builtInMeta.labelZh}」（保留门禁模式 ${currentWs.gateMode}，未自动入队生图${removedNote}）。`,
              activePresetId: target,
              changedBlockIds: diffed.changedBlockIds,
              removedBlockIds: diffed.removedBlockIds,
              preservedBlockIds: diffed.preservedBlockIds,
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const customRecord = await controller.presetLibrary.findPreset(target);
          throwIfAborted(exec.signal);
          if (!customRecord) {
            const list = await controller.presetLibrary.listPresets();
            return {
              ok: false,
              action: 'apply',
              messageZh: `未找到模板「${target}」。`,
              activePresetId: readActivePresetId(currentWs),
              changedBlockIds: [],
              removedBlockIds: [],
              preservedBlockIds: [],
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const rawInstantiated = controller.presetLibrary.instantiateWorkspace(customRecord, {
            currentGateMode: currentWs.gateMode,
            ...(tierOverride ? { tierOverride } : {}),
          });
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            currentWs,
            rawInstantiated,
            preserveCustomBlocks,
          );
          controller.setWorkspace(diffed.workspace, {
            source: 'agent_tool',
            changedBlockIds: diffed.changedBlockIds,
            actionSummaryZh: `展开自定义模板「${customRecord.labelZh}」`,
          });
          const list = await controller.presetLibrary.listPresets();
          const removedNote =
            diffed.removedBlockIds.length > 0
              ? `；已移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}`
              : diffed.preservedBlockIds.length > 0
                ? `；已保留附加积木: ${diffed.preservedBlockIds.join(', ')}`
                : '';
          return {
            ok: true,
            action: 'apply',
            messageZh: `已展开自定义模板「${customRecord.labelZh}」（保留门禁模式 ${currentWs.gateMode}，未自动入队生图${removedNote}）。`,
            activePresetId: customRecord.presetId,
            changedBlockIds: diffed.changedBlockIds,
            removedBlockIds: diffed.removedBlockIds,
            preservedBlockIds: diffed.preservedBlockIds,
            builtInPresets,
            customPresets: list.map(serializeCustomPresetSummary),
            savedPreset: serializeCustomPresetSummary(customRecord),
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'delete') {
          const target = typeof args.presetId === 'string' ? args.presetId.trim() : '';
          const removed = await controller.presetLibrary.deletePreset(target);
          throwIfAborted(exec.signal);
          controller.broadcastSse('presets_updated', {
            customPresets: removed.allPresets,
          });
          const currentWs = controller.getWorkspace();
          const rootHat = currentWs.blocks[currentWs.rootHatId];
          const matchesDeletedPreset = Boolean(
            rootHat && rootHat.params.presetId === removed.deleted.presetId,
          );
          const matchesDeletedWsId =
            currentWs.workspaceId === `ws_${removed.deleted.presetId}`;
          if (matchesDeletedPreset || matchesDeletedWsId) {
            controller.setWorkspace(
              {
                ...currentWs,
                ...(matchesDeletedWsId ? { workspaceId: 'ws_default' } : {}),
                blocks:
                  matchesDeletedPreset && rootHat
                    ? {
                        ...currentWs.blocks,
                        [currentWs.rootHatId]: {
                          ...rootHat,
                          params: {
                            ...rootHat.params,
                            presetId: '',
                          },
                        },
                      }
                    : currentWs.blocks,
                updatedAt: new Date().toISOString(),
              },
              {
                source: 'agent_tool',
                changedBlockIds: [currentWs.rootHatId],
                actionSummaryZh: `删除自定义模板「${removed.deleted.labelZh}」`,
              },
            );
          }
          return {
            ok: true,
            action: 'delete',
            messageZh: `已删除自定义模板「${removed.deleted.labelZh}」（ID: ${removed.deleted.presetId}）。`,
            activePresetId: readActivePresetId(controller.getWorkspace()),
            builtInPresets,
            customPresets: removed.allPresets.map(serializeCustomPresetSummary),
            savedPreset: null,
            deletedPresetId: removed.deleted.presetId,
            submittedToQueue: false,
          };
        }

        const list = await controller.presetLibrary.listPresets();
        return {
          ok: false,
          action,
          messageZh: `未知模板操作 action="${action}"。`,
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: list.map(serializeCustomPresetSummary),
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      } catch (err) {
        const list = await controller.presetLibrary.listPresets().catch(() => []);
        const msg =
          err instanceof PresetLibraryError || err instanceof Error
            ? err.message
            : '自定义模板操作异常';
        return {
          ok: false,
          action,
          messageZh: msg,
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: list.map(serializeCustomPresetSummary),
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 8. comfy_env_setup (Hardware & Distro Diagnosis + Pending Bootstrap Plan)
  // ---------------------------------------------------------------------------
  const envSetupTool: ToolDefinition = {
    name: 'comfy_env_setup',
    description:
      '体检本机显卡/磁盘与已有 ComfyUI 整合包（秋叶绘世包/便携版/Desktop/Stability Matrix），或按显卡与画风生成本地一键自适应部署/精选底座补装待确认单（严禁静默下载，生成的确认单推送至工作台抽屉由人工点击确认后才启动）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'inspect',
            'scan_existing',
            'prepare_bootstrap',
            'list_custom_nodes',
            'prepare_custom_nodes',
          ],
          description:
            'inspect=读取全景硬件/盘符/模型与扩展节点体检；scan_existing=扫描本机可用整合包；prepare_bootstrap=生成待确认的部署/底座下载单；list_custom_nodes=查看四大白名单扩展节点安装状态；prepare_custom_nodes=生成受控扩展节点安装确认单。',
        },
        customScanDir: {
          type: 'string',
          description: '可选：指定要识别的整合包根目录路径（scan_existing 时使用）。',
        },
        mode: {
          type: 'string',
          enum: ['full_engine_and_models', 'models_only'],
          description:
            'prepare_bootstrap 模式：full_engine_and_models=从零部署 Python3.12+PyTorch+ComfyUI+底座；models_only=为当前环境单独补装精选底座包。',
        },
        targetRootDir: {
          type: 'string',
          description: '可选：指定部署目标目录路径。',
        },
        stylePreference: {
          type: 'string',
          enum: ['recommended', 'anime', 'photoreal', 'oriental', 'fast', 'multimodal'],
          description: '可选：当未显式传 selectedPacks 时，按用户画风偏好自动挑选适配本机显卡的精选底座包。',
        },
        selectedPacks: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选：精选底座包 ID 列表（如 illustrious_xl_v20, noobai_xl_v11, animagine_xl_40, juggernaut_xl_v11, realvis_xl_v50, helloworld_xl_70, dreamshaper_xl_lightning, krea2_turbo_nvfp4, krea2_turbo_fp8, qwen_image_fp8, controlnet_union_sdxl_promax, controlnet_union_krea_flux_fp8, essential_upscale_vae_kit）。',
        },
        selectedCustomNodes: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选：prepare_custom_nodes 时勾选的白名单扩展节点包 ID 列表（comfyui_controlnet_aux, comfyui_gguf, comfyui_kjnodes, comfyui_impact_pack）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      const act = typeof a.action === 'string' ? a.action.trim() : 'inspect';
      return act === 'inspect' || act === 'scan_existing' || act === 'list_custom_nodes';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          summaryZh: { type: 'string' },
          started: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          report: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
          discoveredDistros: {
            type: 'array',
            items: { type: 'object' },
          },
          recommendedPacks: {
            type: 'array',
            items: { type: 'object' },
          },
          pendingBootstrapJob: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
          customNodes: {
            type: 'array',
            items: { type: 'object' },
          },
          pendingCustomNodeJob: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
        },
        required: [
          'ok',
          'action',
          'summaryZh',
          'started',
          'autoRunExemptBlocked',
          'report',
          'discoveredDistros',
          'recommendedPacks',
          'pendingBootstrapJob',
        ],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Env Setup (${String(r.action ?? 'inspect')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const rep = asRecord(r.report);
        if (Object.keys(rep).length > 0) {
          lines.push(
            `GPU: ${String(rep.gpuLabel ?? 'unknown')} | Distro: ${String(rep.distroLabelZh ?? 'unknown')} | Ownership: ${String(rep.ownershipMode ?? 'unknown')}`,
          );
        }
        const distros = Array.isArray(r.discoveredDistros) ? r.discoveredDistros : [];
        if (distros.length > 0) {
          lines.push(`Discovered Local Distros (${distros.length}):`);
          for (const rawD of distros) {
            const d = asRecord(rawD);
            lines.push(
              `  - ${sanitizeAngleBracketsForToolText(String(d.labelZh ?? d.distroKind ?? 'distro'))} [${String(d.distroKind ?? 'unknown')}, torch=${String(d.detectedTorchBackend ?? 'unknown')}, models=${String(d.modelSummaryCount ?? 0)}] :: root=${String(d.rootDir ?? '')} | assets=${String(d.primaryAssetRoot ?? '')}`,
            );
          }
        }
        const customNodes = Array.isArray(r.customNodes) ? r.customNodes : [];
        if (customNodes.length > 0) {
          lines.push(`Curated Custom Nodes (${customNodes.length}):`);
          for (const rawN of customNodes) {
            const n = asRecord(rawN);
            const pathPart =
              typeof n.installedPath === 'string' && n.installedPath ? ` :: ${n.installedPath}` : '';
            lines.push(
              `  - ${String(n.nodeId ?? '')} [${String(n.state ?? 'not_installed')}] — ${sanitizeAngleBracketsForToolText(String(n.titleZh ?? ''))} (tag=${String(n.pinnedTag ?? '')})${pathPart}`,
            );
          }
        }
        const pending = asRecord(r.pendingBootstrapJob);
        if (Object.keys(pending).length > 0) {
          lines.push(
            `Pending Approval Plan: ${String(pending.jobId ?? '')} -> Target: ${String(pending.targetRootDir ?? '')} (started=false, awaiting human confirmation in UI drawer)`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args: unknown, rawResult: unknown) {
        const r = asRecord(rawResult);
        return {
          toolKind: 'env_setup',
          autoRunExemptBlocked: r.autoRunExemptBlocked === true,
          messageZh: r.summaryZh,
        };
      },
    },
    async execute(rawArgs: unknown, exec): Promise<unknown> {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'inspect';

      try {
        const report = controller.inspectEnvironment
          ? await controller.inspectEnvironment()
          : null;
        throwIfAborted(exec.signal);

        if (action === 'list_custom_nodes') {
          const customNodes = controller.customNodeManager
            ? await controller.customNodeManager.listNodes()
            : [];
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action,
            summaryZh: `已读取 ${customNodes.length} 个受控白名单社区扩展节点状态。`,
            started: false,
            autoRunExemptBlocked: false,
            report,
            discoveredDistros: [],
            recommendedPacks: [],
            pendingBootstrapJob: null,
            customNodes,
            pendingCustomNodeJob: null,
          };
        }

        if (action === 'prepare_custom_nodes') {
          if (!controller.customNodeManager) {
            return {
              ok: false,
              action,
              summaryZh: '当前宿主实例未启用扩展节点管家。',
              started: false,
              autoRunExemptBlocked: true,
              report,
              discoveredDistros: [],
              recommendedPacks: [],
              pendingBootstrapJob: null,
              customNodes: [],
              pendingCustomNodeJob: null,
            };
          }
          const rawNodes = Array.isArray(args.selectedCustomNodes)
            ? args.selectedCustomNodes
            : ['comfyui_controlnet_aux'];
          const preparedNodes = await controller.customNodeManager.prepareInstall({
            selectedNodes: rawNodes,
            origin: 'agent_tool',
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);
          const safeNodeJob = controller.customNodeManager.sanitizeJobForAgent(preparedNodes);
          const customNodes = await controller.customNodeManager.listNodes();
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action,
            summaryZh: `已生成 ${preparedNodes.selectedNodes.length} 个白名单扩展节点安装确认单（含 PyTorch 防覆盖版本锁），已推送至「🩺 环境与底座 -> 🧩 扩展节点」页签，请人工确认后启动安装。`,
            started: false,
            autoRunExemptBlocked: true,
            report,
            discoveredDistros: [],
            recommendedPacks: [],
            pendingBootstrapJob: null,
            customNodes,
            pendingCustomNodeJob: safeNodeJob,
          };
        }

        if (action === 'scan_existing') {
          const customScanDir =
            typeof args.customScanDir === 'string' ? args.customScanDir.trim() : undefined;
          const distros = controller.scanLocalDistros
            ? await controller.scanLocalDistros(customScanDir)
            : [];
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action,
            summaryZh:
              distros.length > 0
                ? `扫描到 ${distros.length} 个本机可用 ComfyUI 环境（可在工作台「🩺 环境与底座」抽屉一键无损接入）。`
                : '未在常见盘符路径下扫描到已有 ComfyUI 整合包，可使用一键本地自适应部署功能。',
            started: false,
            autoRunExemptBlocked: false,
            report,
            discoveredDistros: distros,
            recommendedPacks: [],
            pendingBootstrapJob: null,
          };
        }

        if (action === 'prepare_bootstrap') {
          if (!controller.bootstrapProvisioner) {
            return {
              ok: false,
              action,
              summaryZh: '当前宿主实例未启用自动部署器。',
              started: false,
              autoRunExemptBlocked: true,
              report,
              discoveredDistros: [],
              recommendedPacks: [],
              pendingBootstrapJob: null,
            };
          }

          const { gpu, packs } = await controller.bootstrapProvisioner.getHydratedCatalog({
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);
          let chosenPacks: import('../shared/index.js').BootstrapModelPackId[] = [];

          if (Array.isArray(args.selectedPacks) && args.selectedPacks.length > 0) {
            const { isBootstrapModelPackId } = await import('../shared/index.js');
            throwIfAborted(exec.signal);
            chosenPacks = args.selectedPacks.filter(isBootstrapModelPackId);
          } else {
            const pref = typeof args.stylePreference === 'string' ? args.stylePreference : 'recommended';
            if (pref === 'anime') {
              chosenPacks = ['illustrious_xl_v20', 'noobai_xl_v11', 'essential_upscale_vae_kit'];
            } else if (pref === 'photoreal') {
              chosenPacks = ['juggernaut_xl_v11', 'realvis_xl_v50', 'essential_upscale_vae_kit'];
            } else if (pref === 'oriental') {
              chosenPacks = ['helloworld_xl_70', 'illustrious_xl_v20', 'essential_upscale_vae_kit'];
            } else if (pref === 'fast') {
              chosenPacks = ['dreamshaper_xl_lightning', 'essential_upscale_vae_kit'];
            } else if (pref === 'multimodal') {
              chosenPacks = gpu.isBlackwellSm120
                ? ['krea2_turbo_nvfp4', 'qwen_image_fp8', 'essential_upscale_vae_kit']
                : gpu.vramTotalBytes > 0 && gpu.vramTotalBytes < 11.5 * 1024 ** 3
                  ? ['krea2_turbo_gguf_q4km', 'essential_upscale_vae_kit']
                  : ['krea2_turbo_fp8', 'qwen_image_fp8', 'essential_upscale_vae_kit'];
            } else {
              const { getRecommendedInitialPacksForGpu } = await import('../shared/index.js');
              throwIfAborted(exec.signal);
              chosenPacks = [...getRecommendedInitialPacksForGpu(gpu)];
            }
          }

          const mode =
            args.mode === 'models_only' ? 'models_only' : 'full_engine_and_models';
          const targetRootDir =
            typeof args.targetRootDir === 'string' && args.targetRootDir.trim()
              ? args.targetRootDir.trim()
              : undefined;

          throwIfAborted(exec.signal);
          const prepared = await controller.bootstrapProvisioner.preparePlan({
            mode,
            ...(targetRootDir ? { targetRootDir } : {}),
            selectedPacks: chosenPacks,
            origin: 'agent_tool',
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);

          const safeJob = controller.bootstrapProvisioner.sanitizeJobForAgent(prepared);
          return {
            ok: true,
            action,
            summaryZh: `已按本机显卡（${gpu.modelName}）生成待确认${mode === 'models_only' ? '精选底座下载' : '本地自适应部署'}单（勾选 ${chosenPacks.length} 款模型包），已推送至「🩺 环境与底座」抽屉，请人工核对磁盘空间并点击确认后启动。`,
            started: false,
            autoRunExemptBlocked: true,
            report,
            discoveredDistros: [],
            recommendedPacks: packs.filter((p) => chosenPacks.includes(p.packId)),
            pendingBootstrapJob: safeJob,
          };
        }

        // Default: `inspect`
        const catalogInfo = controller.bootstrapProvisioner
          ? await controller.bootstrapProvisioner.getHydratedCatalog({ signal: exec.signal })
          : null;
        throwIfAborted(exec.signal);
        return {
          ok: true,
          action: 'inspect',
          summaryZh: report
            ? `环境体检完成：${report.distroLabelZh}（${report.gpuLabel}，状态：${report.ownershipMode}）。`
            : '已读取基础状态。',
          started: false,
          autoRunExemptBlocked: false,
          report,
          discoveredDistros: [],
          recommendedPacks:
            catalogInfo?.packs.filter((p) => p.defaultRecommended).map((p) => ({
              packId: p.packId,
              titleZh: p.titleZh,
              fitBadgeZh: p.fitBadgeZh,
              installed: p.installed,
            })) ?? [],
          pendingBootstrapJob: controller.bootstrapProvisioner
            ? controller.bootstrapProvisioner.sanitizeJobForAgent(
                controller.bootstrapProvisioner.getActiveJob(),
              )
            : null,
        };
      } catch (err) {
        // R2-22: Never swallow AbortSignal cancellation into a normal tool return object
        if (exec.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '环境诊断/准备异常',
          started: false,
          autoRunExemptBlocked: true,
          report: null,
          discoveredDistros: [],
          recommendedPacks: [],
          pendingBootstrapJob: null,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 9. comfy_workflow_import (Wild .png / .json Workflow X-Ray & Redline Sanitizer)
  // ---------------------------------------------------------------------------
  const workflowImportTool: ToolDefinition = {
    name: 'comfy_workflow_import',
    description:
      '体检外部野生 ComfyUI .png 成图（解析 tEXt/iTXt/zTXt 元数据）或 .json 工作流（兼容 API 节点图与 UI LiteGraph），检测 RX 9070 XT 16G / 8G 三条崩溃红线（裸 VAEDecode / 256 分块、潜空间二遍 Hires.fix、Krea 2 CFG>1.0）及高危 .ckpt/.pt/.pickle 权重，并可清洗转换为安全 Scratch 积木流推送至画布（严禁静默出图，导入后保持先审再跑模式）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'apply_sanitized'],
          description:
            'inspect=只读体检并推送报告至工作台抽屉；apply_sanitized=执行红线清洗并将安全积木链加载到画布（不自动出图）。',
        },
        workflowJson: {
          type: 'string',
          description: '可选：ComfyUI API JSON 或 UI LiteGraph JSON 文本。',
        },
        filePath: {
          type: 'string',
          description:
            '可选：位于 ComfyUI-Shared 的 input / output / workflows 目录内的 .png 成图或 .json 相对路径。',
        },
        filename: {
          type: 'string',
          description: '可选：展示用源文件名（如 wild_4090_workflow.json）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'inspect') === 'inspect';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          appliedToCanvas: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          summaryZh: { type: 'string' },
          report: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
        },
        required: [
          'ok',
          'action',
          'appliedToCanvas',
          'autoRunExemptBlocked',
          'summaryZh',
          'report',
        ],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Workflow Doctor (${String(r.action ?? 'inspect')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const rep = asRecord(r.report);
        const ext = asRecord(rep.extracted);
        if (Object.keys(ext).length > 0) {
          lines.push(
            `Arch: ${String(ext.inferredArch ?? 'unknown')} | Tier: ${String(ext.mappedTier ?? 'balanced_864p')} | Redlines Fixed: ${String(rep.redlineInterceptCount ?? 0)} | Unsafe Weights Stripped: ${String(rep.securityInterceptCount ?? 0)}`,
          );
        }
        const findings = Array.isArray(rep.findings) ? rep.findings : [];
        for (const f of findings.slice(0, 5)) {
          const rec = asRecord(f);
          lines.push(
            `- [${String(rec.severity ?? 'INFO')}] ${sanitizeAngleBracketsForToolText(String(rec.titleZh ?? ''))} -> ${sanitizeAngleBracketsForToolText(String(rec.afterActionZh ?? ''))}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = args.action === 'apply_sanitized' ? 'apply_sanitized' : 'inspect';
      const rawWorkflowJson = typeof args.workflowJson === 'string' ? args.workflowJson : '';
      const workflowJson = rawWorkflowJson.trim();
      // Only in-process callers can supply a Buffer. The public DSH/MCP schema stays JSON-only.
      const workflowBytes = Buffer.isBuffer(args.workflowBytes) ? args.workflowBytes : undefined;
      const rawFilePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
      const explicitName = typeof args.filename === 'string' ? args.filename.trim() : '';

      try {
        const installedCustomNodeIds = controller.customNodeManager
          ? await controller.customNodeManager.getEnabledNodeIds().catch(() => [])
          : [];
        const inflateZlibBytes = (compressed: Uint8Array, maxOutputBytes: number): Uint8Array =>
          inflateSync(Buffer.from(compressed), { maxOutputLength: maxOutputBytes });
        const inspectWorkflowFn = controller.inspectWorkflow ?? inspectAndSanitizeWildWorkflow;

        const maxWorkflowBytes = Math.max(
          1,
          controller.maxWorkflowImportBytes ?? MAX_WORKFLOW_IMPORT_BYTES,
        );
        let report;
        if (workflowBytes || workflowJson) {
          const size = workflowBytes?.byteLength ?? Buffer.byteLength(rawWorkflowJson, 'utf8');
          if (size > maxWorkflowBytes) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `安全拦截：工作流大小（${size} bytes）超过上限（${maxWorkflowBytes} bytes），已拒绝解析。`,
              report: null,
            };
          }
          report = inspectWorkflowFn(
            workflowBytes
              ? { kind: 'bytes', bytes: workflowBytes, filename: explicitName }
              : { kind: 'json_text', jsonText: rawWorkflowJson, filename: explicitName || 'agent-workflow.json' },
            { installedCustomNodeIds, inflateZlibBytes },
          );
        } else if (rawFilePath) {
          // R2-17: Validate allowed extension (.png/.json) BEFORE opening or reading any file on disk!
          const candidateExt = path.extname(rawFilePath).toLowerCase();
          if (
            !(ALLOWED_WORKFLOW_FILE_EXTENSIONS as readonly string[]).includes(candidateExt)
          ) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `格式校验拦截：工作流体检仅允许读取 .png / .json 文件，已拒绝「${path.basename(rawFilePath)}」（不支持格式 ${candidateExt || '无后缀'}）。`,
              report: null,
            };
          }

          const sharedDir = path.resolve(
            controller.resolveSharedDir
              ? await controller.resolveSharedDir()
              : controller.settings.comfySharedDir,
          );
          const candidatePaths = path.isAbsolute(rawFilePath)
            ? [path.resolve(rawFilePath)]
            : [
                path.resolve(sharedDir, 'input', rawFilePath),
                path.resolve(sharedDir, 'output', rawFilePath),
                path.resolve(sharedDir, 'workflows', rawFilePath),
                path.resolve(sharedDir, rawFilePath),
              ];
          let loadedBytes: Buffer | null = null;
          let resolvedName = explicitName || path.basename(rawFilePath);
          for (const candidate of candidatePaths) {
            try {
              // R2-07 & R2-17: Validate against single trusted sharedDir with extension + bounded size check on handle!
              const found = await readFileWithinRealRoot(sharedDir, candidate, {
                maxBytes: maxWorkflowBytes,
                allowedExtensions: ALLOWED_WORKFLOW_FILE_EXTENSIONS,
              });
              if (found) {
                loadedBytes = found.bytes;
                resolvedName = explicitName || path.basename(found.realPath);
                break;
              }
            } catch (err) {
              if (err instanceof PathBoundaryViolationError) {
                continue;
              }
              if (
                err instanceof FileSizeLimitExceededError ||
                err instanceof FileExtensionNotAllowedError
              ) {
                return {
                  ok: false,
                  action,
                  appliedToCanvas: false,
                  autoRunExemptBlocked: true,
                  summaryZh: `安全拦截（大小/格式超限）：${err.message}`,
                  report: null,
                };
              }
              throw err;
            }
          }
          if (!loadedBytes) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `安全边界或文件不存在：仅允许读取 ComfyUI-Shared 目录内的 .png/.json 文件（未找到 ${rawFilePath}）。`,
              report: null,
            };
          }
          report = inspectWorkflowFn(
            { kind: 'bytes', bytes: loadedBytes, filename: resolvedName },
            { installedCustomNodeIds, inflateZlibBytes },
          );
        } else {
          return {
            ok: false,
            action,
            appliedToCanvas: false,
            autoRunExemptBlocked: true,
            summaryZh: '请提供 workflowJson 文本或位于 ComfyUI-Shared 内的 filePath（.png/.json）。',
            report: null,
          };
        }

        throwIfAborted(runCtx.signal);

        let appliedToCanvas = false;
        if (action === 'apply_sanitized') {
          const candidateWs = { ...report.sanitizedWorkspace, gateMode: 'review_first' as const };
          const candidateCompiled = compileWorkspaceAst(candidateWs, { installedCustomNodeIds });
          const applyDecision = canApplySanitizedWorkflow(report, candidateCompiled);
          if (!applyDecision.allowed) {
            controller.broadcastSse('workflow_inspected', {
              report,
              origin: 'agent_tool',
              appliedToCanvas: false,
            });
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: applyDecision.reasonZh,
              report,
            };
          }
          controller.broadcastSse('workflow_inspected', {
            report,
            origin: 'agent_tool',
            appliedToCanvas: true,
          });
          controller.setWorkspace(candidateWs, {
            source: 'agent_tool',
            actionSummaryZh: report.headlineZh,
            awaitingUserApproval: true,
            forceReviewFirst: true,
          });
          appliedToCanvas = true;
        } else {
          controller.broadcastSse('workflow_inspected', {
            report,
            origin: 'agent_tool',
            appliedToCanvas: false,
          });
        }

        return {
          ok: true,
          action,
          appliedToCanvas,
          autoRunExemptBlocked: true,
          summaryZh: appliedToCanvas
            ? `${report.headlineZh}（已加载至积木画布并保持「先审积木再跑」门禁，请用户核对后点击生成）。`
            : `${report.headlineZh}（体检报告已同步至工作台「工作流体检」抽屉）。`,
          report,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return {
          ok: false,
          action,
          appliedToCanvas: false,
          autoRunExemptBlocked: true,
          summaryZh: err instanceof Error ? err.message : '工作流体检异常',
          report: null,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 10. comfy_gallery_manage (T015 Persistent Artwork Gallery Management)
  // ---------------------------------------------------------------------------
  const galleryManageTool: ToolDefinition = {
    name: 'comfy_gallery_manage',
    description:
      '管理持久化作品画廊（位于 <ComfyUI-Shared>/gallery/）：支持检索历史出图（list）、星标收藏防淘汰（star）、一键恢复原配方与锁定 Seed 到画布（restore）、将画廊成图原子送入画布的图生图/ControlNet/局部重绘积木（send_to_img2img / send_to_controlnet / send_to_inpaint）以及删除作品与清理无引用资产（delete）。所有画布回写动作均保持「先审积木再跑」且严禁静默出图。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'sync_outputs',
            'star',
            'restore',
            'send_to_img2img',
            'send_to_controlnet',
            'send_to_inpaint',
            'delete',
          ],
          description:
            'list=筛选列出画廊作品（首次打开自动只读回填 output/ 下历史 ComfyScratch_* 成图）；sync_outputs=手动增量扫描回填 output/ 目录历史成图；star=设置/取消星标；restore=恢复原工作流配方（不自动出图）；send_to_img2img/send_to_controlnet/send_to_inpaint=将作品送入画布对应输入积木（自动解决互斥冲突且不自动出图）；delete=删除记录并回收无引用资产。',
        },
        entryId: {
          type: 'string',
          description: '目标作品 entryId（或 jobId），用于 star / restore / send_to_* / delete。',
        },
        q: {
          type: 'string',
          description: '仅 list：按标题、提示词、模型名、LoRA 或 Seed 模糊搜索。',
        },
        arch: {
          type: 'string',
          enum: ['all', 'krea2', 'illustrious'],
          description: '仅 list：按底座架构筛选（默认 all）。',
        },
        starredOnly: {
          type: 'boolean',
          description: '仅 list：是否仅返回已星标收藏的作品。',
        },
        starred: {
          type: 'boolean',
          description: '仅 star：true 为收藏星标，false 为取消星标（默认 true）。',
        },
        lockSeed: {
          type: 'boolean',
          description: '仅 restore：是否将采样器锁定为原作品 Seed（默认 true）。',
        },
        imageIndex: {
          type: 'number',
          description: '仅 send_to_*：多图输出时的图片索引（默认 0）。',
        },
        limit: {
          type: 'number',
          description: '仅 list：最多返回条数（默认 12，上限 50）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'list') === 'list';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          autoRunExemptBlocked: { type: 'boolean' },
          summaryZh: { type: 'string' },
          totalCount: { type: 'number' },
          entries: { type: 'array', items: { type: 'object' } },
          entryId: { type: 'string' },
          mountedBlockId: { type: 'string' },
          relativePath: { type: 'string' },
          outputImageUrls: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'action', 'summaryZh'],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Gallery (${String(r.action ?? 'list')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const list = Array.isArray(r.entries) ? r.entries : [];
        for (const item of list.slice(0, 10)) {
          const rec = asRecord(item);
          const starMark = rec.starred === true ? '[STAR] ' : '';
          lines.push(
            `- ${starMark}${String(rec.entryId ?? '')} | ${sanitizeAngleBracketsForToolText(String(rec.titleZh ?? ''))} | ${String(rec.arch ?? '')} | Seed #${String(rec.seed ?? '')} | ${String(rec.tier ?? '')}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'list';
      const gallery = controller.galleryLibrary;
      if (!gallery) {
        return {
          ok: false,
          action,
          summaryZh: '当前宿主实例未启用持久化作品画廊服务。',
        };
      }

      try {
        if (action === 'list') {
          const q = typeof args.q === 'string' ? args.q : undefined;
          const arch =
            args.arch === 'krea2' || args.arch === 'illustrious' ? args.arch : 'all';
          const starredOnly = args.starredOnly === true;
          const limit = Math.max(
            1,
            Math.min(50, Math.trunc(typeof args.limit === 'number' ? args.limit : 12)),
          );
          const filtered = await gallery.listEntries({
            ...(q ? { q } : {}),
            arch,
            starredOnly,
          });
          throwIfAborted(runCtx.signal);
          const sliced = filtered.slice(0, limit).map((e) => ({
            entryId: e.entryId,
            jobId: e.jobId,
            titleZh: e.titleZh,
            arch: e.arch,
            tier: e.tier,
            seed: e.seed,
            starred: e.starred,
            baseModelName: e.baseModelName,
            loraNames: e.loraNames,
            createdAt: e.createdAt,
            imageUrls: e.imageUrls,
            ...(e.beforeReferenceImageUrl
              ? { beforeReferenceImageUrl: e.beforeReferenceImageUrl }
              : {}),
          }));
          return {
            ok: true,
            action: 'list',
            totalCount: filtered.length,
            entries: sliced,
            outputImageUrls: sliced.slice(0, 4).flatMap((e) => e.imageUrls.slice(0, 1)),
            summaryZh:
              filtered.length === 0
                ? '作品画廊暂无匹配的持久化成图记录。'
                : `共找到 ${filtered.length} 件持久化作品（展示前 ${sliced.length} 件）。`,
          };
        }

        if (action === 'sync_outputs') {
          const synced = await gallery.syncLegacyOutputs();
          throwIfAborted(runCtx.signal);
          if (synced.importedCount > 0) {
            controller.broadcastSse('gallery_updated', {
              entries: synced.allEntries,
              latestEntry: synced.allEntries[0] ?? null,
            });
          }
          const sliced = synced.allEntries.slice(0, 12).map((e) => ({
            entryId: e.entryId,
            jobId: e.jobId,
            titleZh: e.titleZh,
            arch: e.arch,
            tier: e.tier,
            seed: e.seed,
            starred: e.starred,
            baseModelName: e.baseModelName,
            loraNames: e.loraNames,
            createdAt: e.createdAt,
            imageUrls: e.imageUrls,
          }));
          return {
            ok: true,
            action: 'sync_outputs',
            totalCount: synced.allEntries.length,
            entries: sliced,
            outputImageUrls: sliced.slice(0, 4).flatMap((e) => e.imageUrls.slice(0, 1)),
            summaryZh:
              synced.importedCount > 0
                ? `已从 output/ 目录只读回填 ${synced.importedCount} 张历史成图至画廊（当前共 ${synced.allEntries.length} 件）。`
                : `output/ 目录暂无未收录的新历史成图（当前画廊共 ${synced.allEntries.length} 件）。`,
          };
        }

        const entryId = typeof args.entryId === 'string' ? args.entryId.trim() : '';
        if (!entryId) {
          return {
            ok: false,
            action,
            summaryZh: `操作 ${action} 需要提供目标作品 entryId（可先调用 comfy_gallery_manage action="list" 查询）。`,
          };
        }

        if (action === 'star') {
          const starred = args.starred !== false;
          const updated = await gallery.setStarred(entryId, starred);
          throwIfAborted(runCtx.signal);
          controller.broadcastSse('gallery_updated', {
            entries: updated.allEntries,
            latestEntry: updated.entry,
          });
          return {
            ok: true,
            action: 'star',
            entryId: updated.entry.entryId,
            totalCount: updated.allEntries.length,
            outputImageUrls: updated.entry.imageUrls.slice(0, 1),
            summaryZh: starred
              ? `已将作品「${updated.entry.titleZh}」设为星标收藏（将永久豁免 200 条自动淘汰）。`
              : `已取消作品「${updated.entry.titleZh}」的星标收藏。`,
          };
        }

        if (action === 'delete') {
          const removed = await gallery.deleteEntry(entryId);
          throwIfAborted(runCtx.signal);
          controller.broadcastSse('gallery_updated', {
            entries: removed.allEntries,
            latestEntry: removed.allEntries[0] ?? null,
          });
          return {
            ok: true,
            action: 'delete',
            entryId: removed.deleted.entryId,
            totalCount: removed.allEntries.length,
            summaryZh: `已从画廊删除作品「${removed.deleted.titleZh}」并清理 ${removed.removedAssetFiles.length} 个无引用资产文件。`,
          };
        }

        if (action === 'restore') {
          const entry = await gallery.findEntry(entryId);
          throwIfAborted(runCtx.signal);
          if (!entry) {
            return {
              ok: false,
              action: 'restore',
              summaryZh: `未找到画廊作品「${entryId}」。`,
            };
          }
          const lockSeed = args.lockSeed !== false;
          const restoredAst = gallery.instantiateRestoredWorkspace(entry, {
            lockSeed,
            forceReviewFirst: true,
          });
          const compiled = controller.setWorkspace(restoredAst, {
            source: 'agent_tool',
            awaitingUserApproval: true,
            actionSummaryZh: lockSeed
              ? `已从画廊恢复「${entry.titleZh}」并锁定 Seed #${entry.seed}（待用户审阅确认）`
              : `已从画廊恢复「${entry.titleZh}」配方（待用户审阅确认）`,
          });
          return {
            ok: true,
            action: 'restore',
            entryId: entry.entryId,
            autoRunExemptBlocked: true,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            seed: compiled.seed,
            outputImageUrls: entry.imageUrls.slice(0, 1),
            summaryZh: `已恢复画廊作品「${entry.titleZh}」积木配方${lockSeed ? `（锁定 Seed #${entry.seed}）` : ''}，已保持「先审积木再跑」门禁，未自动触发出图。`,
          };
        }

        if (
          action === 'send_to_img2img' ||
          action === 'send_to_controlnet' ||
          action === 'send_to_inpaint'
        ) {
          const target =
            action === 'send_to_img2img'
              ? 'img2img'
              : action === 'send_to_controlnet'
                ? 'controlnet'
                : 'inpaint';
          const imageIndex =
            typeof args.imageIndex === 'number' && Number.isFinite(args.imageIndex)
              ? args.imageIndex
              : 0;
          const sent = await gallery.sendEntryToWorkspaceInput({
            entryId,
            imageIndex,
            target,
            currentWorkspace: controller.getWorkspace(),
            inputDir: controller.processManager.activeInputDir,
            frozenInputDir: controller.processManager.activeFrozenInputDir,
          });
          throwIfAborted(runCtx.signal);
          // Enforce review_first on agent-driven canvas mutations (NEVER silent generate)
          const safeWorkspace: ScratchWorkspaceAst = {
            ...sent.workspace,
            gateMode: 'review_first',
            blocks: sent.workspace.blocks[sent.workspace.rootHatId]
              ? {
                  ...sent.workspace.blocks,
                  [sent.workspace.rootHatId]: {
                    ...sent.workspace.blocks[sent.workspace.rootHatId]!,
                    params: {
                      ...sent.workspace.blocks[sent.workspace.rootHatId]!.params,
                      gateMode: 'review_first',
                    },
                  },
                }
              : sent.workspace.blocks,
          };
          const compiled = controller.setWorkspace(safeWorkspace, {
            source: 'agent_tool',
            changedBlockIds: [sent.mountedBlockId],
            awaitingUserApproval: true,
            actionSummaryZh: `已将画廊作品「${sent.entry.titleZh}」送入 ${target} 积木（待用户审阅确认）`,
          });
          return {
            ok: true,
            action,
            entryId: sent.entry.entryId,
            mountedBlockId: sent.mountedBlockId,
            relativePath: sent.relativePath,
            autoRunExemptBlocked: true,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            outputImageUrls: sent.entry.imageUrls.slice(0, 1),
            summaryZh: `已将画廊作品「${sent.entry.titleZh}」原子复制入 input/${sent.relativePath} 并挂载至画布 ${target} 积木（自动清理互斥冲突，保持「先审积木再跑」未静默出图）。`,
          };
        }

        return {
          ok: false,
          action,
          summaryZh: `不支持的画廊操作 action="${action}"。`,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        if (err instanceof GalleryLibraryError) {
          return {
            ok: false,
            action,
            summaryZh: err.message,
          };
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '作品画廊操作异常',
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 11. comfy_batch_sweep (T016 Serial Safe Seed N-Draw & X/Y Parameter Grid)
  // ---------------------------------------------------------------------------
  const batchSweepTool: ToolDefinition = {
    name: 'comfy_batch_sweep',
    description:
      '管理串行安全（严格 batch_size=1、concurrency=1）的 Seed N 连抽（2/4/8 张）与 X/Y 参数对比网格（X: 2..4 档 × Y: 1..4 档，最多 16 格，自动拼合零原生依赖 PNG 表头总览海报入画廊）。支持查询进度（status）、规划连抽草案（plan_seed_draw）、规划 X/Y 参数对比网格（plan_xy_grid）、中止剩余格（cancel）及将满意单元格参数与锁定 Seed 写回画布（apply_cell）。严守非静默出图门禁：review_first 模式下 plan_* 仅生成通过全格红线预检的待确认草案（0 任务入队），apply_cell 强制 review_first 且不自动出图。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'plan_seed_draw', 'plan_xy_grid', 'cancel', 'apply_cell'],
          description:
            'status=查询当前/最近批次进度与海报；plan_seed_draw=规划 2/4/8 连抽；plan_xy_grid=规划 X/Y 控制变量对比网格；cancel=中止当前批次与剩余格；apply_cell=采纳指定单元格完整参数与锁定 Seed 回画布（不自动出图）。',
        },
        seedDrawCount: {
          type: 'number',
          enum: [2, 4, 8],
          description: '仅 plan_seed_draw：串行连抽张数（仅允许 2、4 或 8，默认 4）。',
        },
        targetQueue: {
          type: 'string',
          enum: ['normal', 'idle'],
          description: '执行队列通道：normal=立即串行执行，idle=投入「离开电脑 · 闲时队列」（默认 normal）。',
        },
        baseSeed: {
          type: 'number',
          description: '可选基准种子（X/Y 网格用于控制变量锁死同一基准 Seed；不传则继承当前画布或派生非禁用 Seed）。',
        },
        xAxisKind: {
          type: 'string',
          enum: [
            'seed',
            'steps',
            'cfg',
            'denoise',
            'lora_strength',
            'controlnet_strength',
            'prompt_variant',
            'tier',
          ],
          description: '仅 plan_xy_grid：X 轴调参维度（必填）。',
        },
        xValues: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          description: '仅 plan_xy_grid：X 轴取值数组（2～4 档）。',
        },
        xTargetBlockId: {
          type: 'string',
          description: '可选：X 轴扫描 lora_strength / controlnet_strength 时指定目标积木 ID。',
        },
        xPromptVariantMode: {
          type: 'string',
          enum: ['append_suffix', 'replace_segment'],
          description: '可选：X 轴为 prompt_variant 时的修改方式（默认 append_suffix）。',
        },
        xPromptReplaceTarget: {
          type: 'string',
          description: '可选：X 轴为 prompt_variant 且模式为 replace_segment 时的待替换原片段。',
        },
        yAxisKind: {
          type: 'string',
          enum: [
            'seed',
            'steps',
            'cfg',
            'denoise',
            'lora_strength',
            'controlnet_strength',
            'prompt_variant',
            'tier',
          ],
          description: '仅 plan_xy_grid：可选 Y 轴调参维度。',
        },
        yValues: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          description: '仅 plan_xy_grid：可选 Y 轴取值数组（1～4 档）。',
        },
        yTargetBlockId: {
          type: 'string',
          description: '可选：Y 轴扫描 lora_strength / controlnet_strength 时指定目标积木 ID。',
        },
        yPromptVariantMode: {
          type: 'string',
          enum: ['append_suffix', 'replace_segment'],
          description: '可选：Y 轴为 prompt_variant 时的修改方式（默认 append_suffix）。',
        },
        yPromptReplaceTarget: {
          type: 'string',
          description: '可选：Y 轴为 prompt_variant 且模式为 replace_segment 时的待替换原片段。',
        },
        generatePoster: {
          type: 'boolean',
          description: '完成后是否自动拼合带表头 PNG 总览海报并持久化入画廊（默认 true）。',
        },
        titleZh: {
          type: 'string',
          description: '可选自定义批次标题。',
        },
        sweepId: {
          type: 'string',
          description: '可选目标批次 ID（用于 cancel / apply_cell）。',
        },
        cellIndex: {
          type: 'number',
          description: '仅 apply_cell：目标单元格 0-based 序号。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'status') === 'status';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          status: { type: 'string' },
          sweepStatus: { type: 'string' },
          requiresManualApproval: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          sweepId: { type: 'string' },
          mode: { type: 'string' },
          rows: { type: 'number' },
          cols: { type: 'number' },
          totalCells: { type: 'number' },
          succeededCount: { type: 'number' },
          cellIndex: { type: 'number' },
          seed: { type: 'number' },
          blockedCellIndices: { type: 'array', items: { type: 'number' } },
          posterImageUrl: { type: 'string' },
          outputImageUrls: { type: 'array', items: { type: 'string' } },
          summaryZh: { type: 'string' },
        },
        required: ['ok', 'action', 'summaryZh'],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `BatchSweep (${String(r.action ?? 'status')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        if (typeof r.sweepId === 'string' && r.sweepId) {
          lines.push(
            `- sweepId=${r.sweepId} | status=${String(r.sweepStatus ?? r.status ?? '')} | cells=${String(r.succeededCount ?? 0)}/${String(r.totalCells ?? 0)}`,
          );
        }
        if (typeof r.posterImageUrl === 'string' && r.posterImageUrl) {
          lines.push(`- poster=${r.posterImageUrl}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'status';
      const manager = controller.batchSweepManager;
      if (!manager) {
        return {
          ok: false,
          action,
          summaryZh: '当前宿主实例未启用串行批次与 X/Y 对比网格引擎。',
        };
      }

      try {
        if (action === 'status') {
          const sweep = manager.getActiveSweep();
          if (!sweep) {
            return {
              ok: true,
              action: 'status',
              status: 'idle',
              summaryZh: '当前暂无运行中或历史串行批次任务。',
            };
          }
          const thumbs = [
            ...(sweep.posterImageUrl ? [sweep.posterImageUrl] : []),
            ...sweep.cells
              .map((c) => c.outputImageUrl)
              .filter((u): u is string => typeof u === 'string' && u.length > 0),
          ].slice(0, 4);
          return {
            ok: true,
            action: 'status',
            status:
              sweep.status === 'draft_awaiting_approval' ? 'awaiting_user_approval' : sweep.status,
            sweepStatus: sweep.status,
            requiresManualApproval: sweep.requiresManualApproval,
            sweepId: sweep.sweepId,
            mode: sweep.mode,
            rows: sweep.rows,
            cols: sweep.cols,
            totalCells: sweep.totalCells,
            succeededCount: sweep.succeededCount,
            ...(sweep.posterImageUrl ? { posterImageUrl: sweep.posterImageUrl } : {}),
            outputImageUrls: thumbs,
            summaryZh: `${sweep.titleZh}（${sweep.status}，已完成 ${sweep.succeededCount}/${sweep.totalCells} 格${sweep.stopReasonZh ? `；${sweep.stopReasonZh}` : ''}）`,
          };
        }

        if (action === 'cancel') {
          const sweepId = typeof args.sweepId === 'string' ? args.sweepId.trim() : undefined;
          const cancelled = await manager.cancelSweep(sweepId || undefined);
          throwIfAborted(runCtx.signal);
          if (!cancelled) {
            return {
              ok: true,
              action: 'cancel',
              status: 'idle',
              summaryZh: '当前没有正在执行或待确认的批次任务。',
            };
          }
          return {
            ok: true,
            action: 'cancel',
            status: cancelled.status,
            sweepStatus: cancelled.status,
            sweepId: cancelled.sweepId,
            totalCells: cancelled.totalCells,
            succeededCount: cancelled.succeededCount,
            summaryZh:
              cancelled.stopReasonZh ??
              `已中止批次 ${cancelled.sweepId}（已完成 ${cancelled.succeededCount}/${cancelled.totalCells} 格）。`,
          };
        }

        if (action === 'apply_cell') {
          const rawCellIdx = args.cellIndex;
          if (typeof rawCellIdx !== 'number' || !Number.isFinite(rawCellIdx) || rawCellIdx < 0) {
            return {
              ok: false,
              action: 'apply_cell',
              summaryZh: 'apply_cell 需要提供有效的非负整数 cellIndex（0-based）。',
            };
          }
          const sweepId = typeof args.sweepId === 'string' ? args.sweepId.trim() : undefined;
          const applied = manager.getCellWorkspaceForApply({
            cellIndex: Math.trunc(rawCellIdx),
            ...(sweepId ? { sweepId } : {}),
          });
          const compiled = controller.setWorkspace(applied.workspace, {
            source: 'agent_tool',
            awaitingUserApproval: true,
            actionSummaryZh: `已采纳批次第 ${applied.cell.cellIndex + 1} 格参数（${applied.cell.summaryZh}）回画布，保持「先审积木再跑」`,
          });
          return {
            ok: true,
            action: 'apply_cell',
            status: 'applied',
            autoRunExemptBlocked: true,
            sweepId: applied.sweepId,
            cellIndex: applied.cell.cellIndex,
            seed: applied.cell.seed,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            ...(applied.cell.outputImageUrl
              ? { outputImageUrls: [applied.cell.outputImageUrl] }
              : {}),
            summaryZh: `已将第 ${applied.cell.cellIndex + 1} 格完整参数与锁定 Seed (#${applied.cell.seed}) 写回主画布，已剥离瞬态字段并强制「先审积木再跑」（未静默出图）。`,
          };
        }

        if (action === 'plan_seed_draw' || action === 'plan_xy_grid') {
          const targetQueue: 'normal' | 'idle' = args.targetQueue === 'idle' ? 'idle' : 'normal';
          const generatePoster = args.generatePoster !== false;
          const titleZh = typeof args.titleZh === 'string' ? args.titleZh.trim() : undefined;
          const baseSeed =
            typeof args.baseSeed === 'number' && Number.isFinite(args.baseSeed)
              ? Math.trunc(args.baseSeed)
              : undefined;

          let planReq: BatchSweepPlanRequest;
          if (action === 'plan_seed_draw') {
            const rawCount =
              typeof args.seedDrawCount === 'number' ? Math.trunc(args.seedDrawCount) : 4;
            planReq = {
              mode: 'seed_draw',
              seedDrawCount: rawCount as SeedDrawCount,
              targetQueue,
              generatePoster,
              ...(baseSeed !== undefined ? { baseSeed } : {}),
              ...(titleZh ? { titleZh } : {}),
            };
          } else {
            if (!isValidSweepAxisKind(args.xAxisKind)) {
              return {
                ok: false,
                action: 'plan_xy_grid',
                summaryZh:
                  'plan_xy_grid 需要提供合法的 xAxisKind（seed/steps/cfg/denoise/lora_strength/controlnet_strength/prompt_variant/tier）。',
              };
            }
            const xValues = Array.isArray(args.xValues)
              ? args.xValues.filter(
                  (v): v is number | string => typeof v === 'number' || typeof v === 'string',
                )
              : [];
            const xAxis: SweepAxisSpec = {
              kind: args.xAxisKind,
              values: xValues,
              ...(typeof args.xTargetBlockId === 'string' && args.xTargetBlockId.trim()
                ? { targetBlockId: args.xTargetBlockId.trim() }
                : {}),
              ...(args.xPromptVariantMode === 'append_suffix' ||
              args.xPromptVariantMode === 'replace_segment'
                ? { promptVariantMode: args.xPromptVariantMode }
                : {}),
              ...(typeof args.xPromptReplaceTarget === 'string' && args.xPromptReplaceTarget.trim()
                ? { promptReplaceTarget: args.xPromptReplaceTarget.trim() }
                : {}),
            };

            let yAxis: SweepAxisSpec | undefined;
            if (args.yAxisKind !== undefined && args.yAxisKind !== null && args.yAxisKind !== '') {
              if (!isValidSweepAxisKind(args.yAxisKind)) {
                return {
                  ok: false,
                  action: 'plan_xy_grid',
                  summaryZh: `非法的 yAxisKind：${String(args.yAxisKind)}。`,
                };
              }
              const yValues = Array.isArray(args.yValues)
                ? args.yValues.filter(
                    (v): v is number | string => typeof v === 'number' || typeof v === 'string',
                  )
                : [];
              if (yValues.length > 0) {
                yAxis = {
                  kind: args.yAxisKind,
                  values: yValues,
                  ...(typeof args.yTargetBlockId === 'string' && args.yTargetBlockId.trim()
                    ? { targetBlockId: args.yTargetBlockId.trim() }
                    : {}),
                  ...(args.yPromptVariantMode === 'append_suffix' ||
                  args.yPromptVariantMode === 'replace_segment'
                    ? { promptVariantMode: args.yPromptVariantMode }
                    : {}),
                  ...(typeof args.yPromptReplaceTarget === 'string' &&
                  args.yPromptReplaceTarget.trim()
                    ? { promptReplaceTarget: args.yPromptReplaceTarget.trim() }
                    : {}),
                };
              }
            }

            planReq = {
              mode: 'xy_grid',
              xAxis,
              ...(yAxis ? { yAxis } : {}),
              targetQueue,
              generatePoster,
              ...(baseSeed !== undefined ? { baseSeed } : {}),
              ...(titleZh ? { titleZh } : {}),
            };
          }

          const workspace = controller.getWorkspace();
          // §12.3: Non-silent generation gate — in `review_first`, NEVER enqueue any job!
          if (workspace.gateMode === 'review_first') {
            const drafted = await manager.createDraft({
              request: planReq,
              baseWorkspace: workspace,
              origin: 'agent_tool',
            });
            throwIfAborted(runCtx.signal);
            if (!drafted.ok || !drafted.sweep) {
              return {
                ok: false,
                action,
                status: 'blocked_by_guardrails',
                blockedCellIndices: drafted.preview.blockedCellIndices,
                totalCells: drafted.preview.totalCells,
                rows: drafted.preview.rows,
                cols: drafted.preview.cols,
                summaryZh: drafted.preview.summaryZh,
              };
            }
            return {
              ok: true,
              action,
              status: 'awaiting_user_approval',
              sweepStatus: drafted.sweep.status,
              requiresManualApproval: true,
              sweepId: drafted.sweep.sweepId,
              mode: drafted.sweep.mode,
              rows: drafted.sweep.rows,
              cols: drafted.sweep.cols,
              totalCells: drafted.sweep.totalCells,
              succeededCount: 0,
              summaryZh: `已通过全格静态红线预检并创建「${drafted.sweep.titleZh}」草案（共 ${drafted.sweep.totalCells} 格 · 严格 batch_size=1 串行）。当前处于「先审积木再跑」模式，0 任务入队，请用户在工坊面板人工确认后启动。`,
            };
          }

          // Canvas is explicitly in `auto_run` mode
          const started = await manager.startSweep({
            request: planReq,
            baseWorkspace: workspace,
            userApproved: true,
            origin: 'agent_tool',
          });
          throwIfAborted(runCtx.signal);
          if (!started.accepted) {
            if (started.status === 'draft_awaiting_approval') {
              return {
                ok: true,
                action,
                status: 'awaiting_user_approval',
                sweepStatus: started.sweep.status,
                requiresManualApproval: true,
                sweepId: started.sweep.sweepId,
                mode: started.sweep.mode,
                rows: started.sweep.rows,
                cols: started.sweep.cols,
                totalCells: started.sweep.totalCells,
                succeededCount: 0,
                summaryZh: `已创建批次草案「${started.sweep.titleZh}」（${started.sweep.totalCells} 格），等待用户人工确认。`,
              };
            }
            return {
              ok: false,
              action,
              status: 'blocked_by_guardrails',
              blockedCellIndices: started.preview.blockedCellIndices,
              totalCells: started.preview.totalCells,
              rows: started.preview.rows,
              cols: started.preview.cols,
              summaryZh: started.errorZh,
            };
          }

          return {
            ok: true,
            action,
            status: 'running',
            sweepStatus: started.sweep.status,
            requiresManualApproval: false,
            sweepId: started.sweep.sweepId,
            mode: started.sweep.mode,
            rows: started.sweep.rows,
            cols: started.sweep.cols,
            totalCells: started.sweep.totalCells,
            succeededCount: 0,
            summaryZh: `已启动串行批次「${started.sweep.titleZh}」（共 ${started.sweep.totalCells} 格 · 严格 batch_size=1 / concurrency=1，目标通道：${targetQueue === 'idle' ? '闲时队列' : '立即串行'}）。`,
          };
        }

        return {
          ok: false,
          action,
          summaryZh: `不支持的批次操作 action="${action}"。`,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        if (err instanceof SweepPlanError || err instanceof BatchSweepError) {
          return {
            ok: false,
            action,
            status: 'blocked_by_guardrails',
            summaryZh: err.message,
          };
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '串行批次操作异常',
        };
      }
    },
  };

  return [
    workspaceGetTool,
    workspacePatchTool,
    presetManageTool,
    generateSubmitTool,
    queueControlTool,
    loraSearchTool,
    trainPrepareTool,
    envSetupTool,
    workflowImportTool,
    galleryManageTool,
    batchSweepTool,
  ];
}

/**
 * Registers all 11 Comfy Scratch Agent Tools on `ctx.tools` with automatic
 * lifecycle disposal via `ctx.effect`.
 */
export function registerComfyAgentTools(
  ctx: Context,
  controller: HostToolsController,
): readonly ToolDefinition[] {
  const definitions = createComfyAgentTools(controller);
  ctx.effect(() => {
    const disposers = definitions.map((def) => ctx.tools.register(def));
    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  }, 'comfy-scratch: agent tools');
  return definitions;
}
