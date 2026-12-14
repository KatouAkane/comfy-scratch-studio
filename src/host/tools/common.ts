import {
  HARDWARE_TIER_PRESETS,
  inspectAndSanitizeWildWorkflow,
  resolveHardwareTierId,
} from '../../compiler/index.js';
import {
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type CompileOutput,
  type DeadlockRecoveryOffer,
  type HardwareBackendProfile,
  type HardwareTierId,
  type QueueJobRecord,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SimulatorMode,
  type SseEventType,
} from '../../shared/index.js';
import type { BatchSweepManager } from '../batch-sweep-manager.js';
import type { ComfyClient } from '../comfy-client.js';
import type { LoraHub } from '../lora-hub.js';
import type { GalleryLibrary } from '../gallery-library.js';
import type { PresetLibrary } from '../preset-library.js';
import type { ProcessManager } from '../process-manager.js';
import type { IdleQueuePolicyState, QueueScheduler } from '../queue-scheduler.js';
import type { TrainerHub } from '../trainer-hub.js';

export interface HostToolsSettingsView {
  readonly comfySharedDir: string;
  readonly proxyUrl: string;
  readonly defaultTier: HardwareTierId;
  readonly comfyBaseUrl?: string;
  readonly simulatorMode?: SimulatorMode;
  readonly hardwareProfile?: HardwareBackendProfile;
}

export interface HostToolsController {
  readonly remoteAction?: (args:Record<string,unknown>,ui?:boolean,signal?:AbortSignal)=>Promise<Record<string,unknown>>;
  readonly macroActions?: ReturnType<typeof import('../macro-library.js').macroActions>;
  readonly storyboard?:import('../storyboard-manager.js').StoryboardManager;
  readonly settings: HostToolsSettingsView;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly queueScheduler: QueueScheduler;
  readonly loraHub?: LoraHub;
  readonly trainerHub?: TrainerHub;
  readonly presetLibrary?: PresetLibrary;
  readonly galleryLibrary?: GalleryLibrary;
  readonly batchSweepManager?: BatchSweepManager;
  readonly bootstrapProvisioner?: import('../bootstrap-provisioner.js').BootstrapProvisioner;
  readonly customNodeManager?: import('../custom-node-manager.js').CustomNodeManager;
  readonly inspectEnvironment?: () => Promise<import('../../shared/index.js').EnvironmentDiagnosticReport>;
  readonly scanLocalDistros?: (customRootDir?: string) => Promise<
    readonly import('../../shared/index.js').DiscoveredDistroCandidate[]
  >;
  readonly resolveSharedDir?: () => Promise<string> | string;
  /** R2-17: Optional override for shared workflow file size ceiling (defaults to MAX_WORKFLOW_IMPORT_BYTES). */
  readonly maxWorkflowImportBytes?: number;
  /** R2-17: Optional injectable workflow parser for deterministic pre-parse rejection testing. */
  readonly inspectWorkflow?: typeof inspectAndSanitizeWildWorkflow;
  readonly applyDirector?: ReturnType<typeof import('../director-route.js').createDirectorHandler>;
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

export function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Tool execution aborted');
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal);
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function getOrderedActiveChain(ast: ScratchWorkspaceAst): ScratchBlockNode[] {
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

export function sanitizeAngleBracketsForToolText(text: string): string {
  return text.replace(/<(?=[a-zA-Z/!])/g, '‹');
}

export function formatPromptPreviewForRender(rawPrompt: string, maxChars: number): string {
  const safe = sanitizeAngleBracketsForToolText(rawPrompt);
  if (safe.length <= maxChars) {
    return safe;
  }
  return `${safe.slice(0, maxChars)}… (truncated, shown ${maxChars} of ${rawPrompt.length} chars)`;
}

export function bytesToMbText(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export interface BackendTruthReport {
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

export async function resolveEffectiveSharedDirForTools(controller: HostToolsController): Promise<string> {
  if (typeof controller.resolveSharedDir === 'function') {
    return await controller.resolveSharedDir();
  }
  return controller.settings.comfySharedDir;
}

export async function probeBackendTruth(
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

export function formatBackendTruthLine(backendInfoRaw: unknown, fallbackState: string): string {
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

export function summarizeWorkspaceForModel(ast: ScratchWorkspaceAst, compiled: CompileOutput) {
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

export function resolveBuiltInWorkspaceId(currentWorkspaceId: string): string {
  return currentWorkspaceId.startsWith('ws_custom_') ? 'ws_default' : currentWorkspaceId;
}

export function applyPresetWithDiffAndOptionalPreservation(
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

export function autoFixDiagnosticsOnAst(ast: ScratchWorkspaceAst, compiled: CompileOutput): {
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
                  arch === 'flux' ? 'flux1-controlnet-union-pro-2.0.safetensors' :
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
        (b) => b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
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

export function generateUniqueBlockId(ast: ScratchWorkspaceAst, prefix: string): string {
  let index = 1;
  while (ast.blocks[`${prefix}_${index}`]) {
    index += 1;
  }
  return `${prefix}_${index}`;
}

export function serializeJobSummary(job: QueueJobRecord) {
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

export function serializeOffer(offer: DeadlockRecoveryOffer) {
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

export function serializeIdleState(state: IdleQueuePolicyState) {
  return {
    awayModeEnabled: state.awayModeEnabled,
    autoIdleDetectionEnabled: state.autoIdleDetectionEnabled,
    systemIdleThresholdMs: state.systemIdleThresholdMs,
    pauseOnUserReturn: state.pauseOnUserReturn,
    pausedByReturn: state.pausedByReturn,
    autoIdleActive: state.autoIdleActive,
  };
}

export function waitForJobSettlement(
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
