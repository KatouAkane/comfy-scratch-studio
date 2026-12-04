import { applyHardwareTierToWorkspace, normalizeDanbooruTags } from '../../compiler/index.js';
import {
  ARCH_LABEL_ZH_MAP,
  BLOCK_CATALOG,
  KREA2_LOCKED_CFG,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  SLOT_LABEL_ZH_MAP,
  buildPresetWorkspaceAst,
  canStackBlocks,
  checkPortCompatibility,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockParamValue,
  type CompileDiagnostic,
  type ExecutionGateMode,
  type HardwareTierId,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SlotSnapCheckResult,
} from '../../shared/index.js';

export interface CreateBlockOptions {
  readonly id?: string;
  readonly arch?: ModelArch;
  readonly params?: Readonly<Record<string, BlockParamValue>>;
  readonly collapsed?: boolean;
}

export type AstMutationResult =
  | { readonly ok: true; readonly ast: ScratchWorkspaceAst; readonly blockId?: string }
  | { readonly ok: false; readonly check: SlotSnapCheckResult };

/**
 * Walks a linked chain of blocks starting at `startId` with cycle protection.
 */
export function getChainIdsFrom(ast: ScratchWorkspaceAst, startId: string | undefined): string[] {
  const result: string[] = [];
  const visited = new Set<string>();
  let cursor = startId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node: ScratchBlockNode | undefined = ast.blocks[cursor];
    if (!node) break;
    result.push(node.id);
    cursor = node.nextId;
  }
  return result;
}

/**
 * Returns the ordered active chain block IDs starting from `rootHatId`.
 */
export function getActiveChainIds(ast: ScratchWorkspaceAst): string[] {
  return getChainIdsFrom(ast, ast.rootHatId);
}

/**
 * Finds the immediate predecessor block whose `nextId === targetId`.
 */
export function findPredecessorId(ast: ScratchWorkspaceAst, targetId: string): string | undefined {
  for (const block of Object.values(ast.blocks)) {
    if (block.nextId === targetId) {
      return block.id;
    }
  }
  return undefined;
}

/**
 * Generates a collision-free block ID based on block kind.
 */
export function generateBlockId(ast: ScratchWorkspaceAst, kind: BlockKind): string {
  const prefixMap: Readonly<Record<BlockKind, string>> = {
    hat_workflow_entry: 'hat',
    macro_quick_preset: 'macro',
    model_krea2_loader: 'model',
    model_illustrious_loader: 'model',
    lora_stack_item: 'lora',
    prompt_positive: 'prompt_pos',
    prompt_negative: 'prompt_neg',
    latent_canvas_size: 'latent',
    sampler_single_pass: 'sampler',
    sampler_second_pass_expert: 'sampler2',
    vae_unified_codec: 'vae',
    image_load_inpaint_mask: 'inpaint',
    image_load_img2img: 'img2img',
    controlnet_guidance: 'controlnet',
    detailer_face_refine: 'detailer',
    image_pixel_upscale: 'upscale',
    image_output_stage: 'output',
  };
  const base = prefixMap[kind];
  let index = 1;
  while (ast.blocks[`${base}_${index}`]) {
    index += 1;
  }
  return `${base}_${index}`;
}

/**
 * Instantiates a fresh `ScratchBlockNode` from `BLOCK_CATALOG`.
 */
export function createBlockFromCatalog(
  ast: ScratchWorkspaceAst,
  kind: BlockKind,
  options: CreateBlockOptions = {},
): ScratchBlockNode {
  const spec = BLOCK_CATALOG[kind];
  const id = options.id ?? generateBlockId(ast, kind);
  const arch = options.arch ?? spec.defaultArch;
  return {
    id,
    kind,
    category: spec.category,
    arch,
    collapsed: options.collapsed ?? spec.expertCollapsedByDefault,
    params: {
      ...spec.defaultParams,
      ...(options.params ?? {}),
    },
    inputs: {},
  };
}

/**
 * Validates inserting or moving `movingBlock` vertically beneath `afterBlockId`.
 * Checks both upper->moving and moving->existingNext compatibility plus architecture isolation.
 */
export function validateStackInsert(
  ast: ScratchWorkspaceAst,
  movingBlock: ScratchBlockNode,
  afterBlockId: string,
): SlotSnapCheckResult {
  if (movingBlock.id === ast.rootHatId) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: '工作流总控帽必须固定位于主链顶部，不可移动到其他积木下方。',
    };
  }
  if (movingBlock.id === afterBlockId) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: '不能将积木拼接在自身下方。',
    };
  }

  const upperBlock = ast.blocks[afterBlockId];
  if (!upperBlock) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `目标拼接点积木「${afterBlockId}」不存在。`,
    };
  }

  const chainArch = inferWorkspaceChainArch(ast);
  const topCheck = canStackBlocks(upperBlock, movingBlock, chainArch);
  if (!topCheck.compatible) {
    return topCheck;
  }

  // If inserting in the middle of a stack, the moving block must also have a bottom tab
  // and be compatible with the block immediately below `afterBlockId`.
  if (upperBlock.nextId && upperBlock.nextId !== movingBlock.id) {
    const lowerBlock = ast.blocks[upperBlock.nextId];
    if (lowerBlock && !lowerBlock.disabled) {
      const bottomCheck = canStackBlocks(movingBlock, lowerBlock, chainArch);
      if (!bottomCheck.compatible) {
        return bottomCheck;
      }
    }
  }

  return { compatible: true };
}

/**
 * Validates snapping `sourceBlock` into a specific typed input socket `targetPortId` on `targetBlockId`.
 */
export function validatePortBind(
  ast: ScratchWorkspaceAst,
  sourceBlock: ScratchBlockNode,
  targetBlockId: string,
  targetPortId: string,
): SlotSnapCheckResult {
  if (sourceBlock.id === targetBlockId) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: '积木不能将自身输出接入自身输入槽口。',
    };
  }

  const targetBlock = ast.blocks[targetBlockId];
  if (!targetBlock) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `目标积木「${targetBlockId}」不存在。`,
    };
  }

  const targetSpec = BLOCK_CATALOG[targetBlock.kind];
  const targetPort = targetSpec.ports.find(
    (port) => port.direction === 'input' && port.portId === targetPortId,
  );
  if (!targetPort) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `积木「${targetSpec.titleZh}」不存在输入槽口「${targetPortId}」。`,
    };
  }

  const sourceSpec = BLOCK_CATALOG[sourceBlock.kind];
  const matchingOutputPort =
    sourceSpec.ports.find((p) => p.direction === 'output' && p.slotType === targetPort.slotType) ??
    sourceSpec.ports.find((p) => p.direction === 'output');

  if (!matchingOutputPort) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `槽口类型不匹配：积木「${sourceSpec.titleZh}」没有可接入「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」的输出槽口。`,
    };
  }

  const chainArch = inferWorkspaceChainArch(ast);
  return checkPortCompatibility(matchingOutputPort, sourceBlock.arch, targetPort, chainArch);
}

function findLastBlockOfKindBefore(
  ast: ScratchWorkspaceAst,
  chainIds: readonly string[],
  stopAtId: string,
  kinds: readonly BlockKind[],
): ScratchBlockNode | undefined {
  let found: ScratchBlockNode | undefined;
  for (const id of chainIds) {
    const node = ast.blocks[id];
    if (node && !node.disabled && kinds.includes(node.kind)) {
      found = node;
    }
    if (id === stopAtId) break;
  }
  return found;
}

function autoWireInsertedBlockInputs(
  ast: ScratchWorkspaceAst,
  blocks: Record<string, ScratchBlockNode>,
  inserted: ScratchBlockNode,
  afterBlockId: string,
): void {
  const spec = BLOCK_CATALOG[inserted.kind];
  const chainIds = getActiveChainIds({ ...ast, blocks });
  const nextInputs: Record<string, string | undefined> = { ...inserted.inputs };

  for (const port of spec.ports) {
    if (port.direction !== 'input' || nextInputs[port.portId]) continue;
    // Find nearest compatible upstream block in the active chain
    let candidateId: string | undefined;
    for (const id of chainIds) {
      if (id === inserted.id) break;
      const candidate = blocks[id];
      if (!candidate || candidate.disabled) continue;
      const candSpec = BLOCK_CATALOG[candidate.kind];
      const outPort = candSpec.ports.find(
        (p) => p.direction === 'output' && p.slotType === port.slotType,
      );
      if (!outPort) continue;
      if (
        port.portId === 'positive_in' &&
        candidate.kind !== 'prompt_positive' &&
        candidate.kind !== 'controlnet_guidance'
      ) {
        continue;
      }
      if (port.portId === 'negative_in' && candidate.kind !== 'prompt_negative') continue;
      if (port.portId === 'lora_in' && candidate.kind !== 'lora_stack_item') continue;
      candidateId = candidate.id;
    }
    if (candidateId) {
      nextInputs[port.portId] = candidateId;
    }
  }

  const chainArch = inferWorkspaceChainArch({ ...ast, blocks });
  const nextParams =
    inserted.kind === 'controlnet_guidance' &&
    chainArch === 'krea2' &&
    inserted.params.controlNetName === BLOCK_CATALOG.controlnet_guidance.defaultParams.controlNetName
      ? {
          ...inserted.params,
          controlNetName: 'flux-krea-union-controlnet-fp8.safetensors',
        }
      : inserted.params;

  blocks[inserted.id] = {
    ...inserted,
    params: nextParams,
    inputs: nextInputs,
  };

  // Rewire immediate downstream consumer when inserting pixel upscale, face detailer, img2img, controlnet, or 2nd-pass sampler
  if (
    (inserted.kind === 'image_pixel_upscale' || inserted.kind === 'detailer_face_refine') &&
    inserted.nextId
  ) {
    const nextNode = blocks[inserted.nextId];
    if (
      nextNode &&
      (nextNode.kind === 'image_output_stage' ||
        nextNode.kind === 'image_pixel_upscale' ||
        nextNode.kind === 'detailer_face_refine')
    ) {
      blocks[nextNode.id] = {
        ...nextNode,
        inputs: {
          ...nextNode.inputs,
          image_in: inserted.id,
        },
      };
    }
  } else if (inserted.kind === 'controlnet_guidance') {
    for (const id of chainIds.slice(chainIds.indexOf(inserted.id) + 1)) {
      const node = blocks[id];
      if (node && (node.kind === 'sampler_single_pass' || node.kind === 'sampler_second_pass_expert')) {
        blocks[node.id] = {
          ...node,
          inputs: {
            ...node.inputs,
            positive_in: inserted.id,
          },
        };
      }
    }
  } else if (inserted.kind === 'image_load_img2img') {
    const samplerAfter = chainIds
      .slice(chainIds.indexOf(inserted.id) + 1)
      .map((id) => blocks[id])
      .find((node) => node?.kind === 'sampler_single_pass');
    if (samplerAfter) {
      blocks[samplerAfter.id] = {
        ...samplerAfter,
        inputs: {
          ...samplerAfter.inputs,
          latent_in: inserted.id,
        },
      };
    }
  } else if (inserted.kind === 'sampler_second_pass_expert') {
    const vaeAfter = chainIds
      .slice(chainIds.indexOf(inserted.id) + 1)
      .map((id) => blocks[id])
      .find((node) => node?.kind === 'vae_unified_codec');
    if (vaeAfter) {
      blocks[vaeAfter.id] = {
        ...vaeAfter,
        inputs: {
          ...vaeAfter.inputs,
          latent_in: inserted.id,
        },
      };
    }
  } else if (inserted.kind === 'lora_stack_item') {
    const upstreamModel = findLastBlockOfKindBefore(ast, chainIds, afterBlockId, [
      'model_krea2_loader',
      'model_illustrious_loader',
    ]);
    if (upstreamModel && !nextInputs.model_in) {
      blocks[inserted.id] = {
        ...blocks[inserted.id]!,
        inputs: {
          ...blocks[inserted.id]!.inputs,
          model_in: upstreamModel.id,
        },
      };
    }
  }
}

/**
 * Inserts a newly instantiated block beneath `afterBlockId` in the vertical stack if compatible.
 */
export function insertBlockAfter(
  ast: ScratchWorkspaceAst,
  kind: BlockKind,
  afterBlockId: string,
  options: CreateBlockOptions = {},
): AstMutationResult {
  const newBlock = createBlockFromCatalog(ast, kind, options);
  const check = validateStackInsert(ast, newBlock, afterBlockId);
  if (!check.compatible) {
    return { ok: false, check };
  }

  const upperBlock = ast.blocks[afterBlockId]!;
  const previousNextId = upperBlock.nextId;

  const nextBlocks: Record<string, ScratchBlockNode> = {
    ...ast.blocks,
    [afterBlockId]: {
      ...upperBlock,
      nextId: newBlock.id,
    },
    [newBlock.id]: {
      ...newBlock,
      ...(previousNextId ? { nextId: previousNextId } : {}),
    },
  };

  autoWireInsertedBlockInputs(ast, nextBlocks, nextBlocks[newBlock.id]!, afterBlockId);

  return {
    ok: true,
    blockId: newBlock.id,
    ast: {
      ...ast,
      blocks: nextBlocks,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Adds a block into `detachedRootIds` (draft bench, excluded from compilation until snapped).
 */
export function addDetachedDraftBlock(
  ast: ScratchWorkspaceAst,
  kind: BlockKind,
  options: CreateBlockOptions = {},
): { readonly ast: ScratchWorkspaceAst; readonly blockId: string } {
  const newBlock = createBlockFromCatalog(ast, kind, options);
  return {
    blockId: newBlock.id,
    ast: {
      ...ast,
      blocks: {
        ...ast.blocks,
        [newBlock.id]: newBlock,
      },
      detachedRootIds: [...ast.detachedRootIds, newBlock.id],
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Moves an existing block (from main chain or detached draft tray) beneath `afterBlockId`.
 */
export function moveBlockAfter(
  ast: ScratchWorkspaceAst,
  blockId: string,
  afterBlockId: string,
): AstMutationResult {
  const moving = ast.blocks[blockId];
  if (!moving) {
    return {
      ok: false,
      check: {
        compatible: false,
        ruleCode: 'E_SLOT_TYPE_MISMATCH',
        reasonZh: `待移动积木「${blockId}」不存在。`,
      },
    };
  }

  const check = validateStackInsert(ast, moving, afterBlockId);
  if (!check.compatible) {
    return { ok: false, check };
  }

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const oldPredId = findPredecessorId(ast, blockId);
  const oldNextId = moving.nextId;

  // Unlink from old position if already in a stack
  if (oldPredId && nextBlocks[oldPredId]) {
    const oldPred = nextBlocks[oldPredId]!;
    if (oldNextId) {
      nextBlocks[oldPredId] = { ...oldPred, nextId: oldNextId };
    } else {
      const { nextId: _drop, ...rest } = oldPred;
      nextBlocks[oldPredId] = rest;
    }
  }

  const targetUpper = nextBlocks[afterBlockId]!;
  const targetNextId = targetUpper.nextId === blockId ? oldNextId : targetUpper.nextId;

  nextBlocks[afterBlockId] = {
    ...targetUpper,
    nextId: blockId,
  };

  if (targetNextId && targetNextId !== blockId) {
    nextBlocks[blockId] = {
      ...moving,
      nextId: targetNextId,
    };
  } else {
    const { nextId: _drop, ...restMoving } = moving;
    nextBlocks[blockId] = restMoving;
  }

  autoWireInsertedBlockInputs(ast, nextBlocks, nextBlocks[blockId]!, afterBlockId);

  const nextDetached = ast.detachedRootIds.filter((id) => id !== blockId);

  return {
    ok: true,
    blockId,
    ast: {
      ...ast,
      blocks: nextBlocks,
      detachedRootIds: nextDetached,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Binds `sourceBlockId` into `targetBlockId.inputs[targetPortId]` after type & arch validation.
 */
export function bindPortConnection(
  ast: ScratchWorkspaceAst,
  sourceBlockId: string,
  targetBlockId: string,
  targetPortId: string,
): AstMutationResult {
  const sourceBlock = ast.blocks[sourceBlockId];
  if (!sourceBlock) {
    return {
      ok: false,
      check: {
        compatible: false,
        ruleCode: 'E_SLOT_TYPE_MISMATCH',
        reasonZh: `源积木「${sourceBlockId}」不存在。`,
      },
    };
  }

  const check = validatePortBind(ast, sourceBlock, targetBlockId, targetPortId);
  if (!check.compatible) {
    return { ok: false, check };
  }

  const targetBlock = ast.blocks[targetBlockId]!;
  return {
    ok: true,
    blockId: targetBlockId,
    ast: {
      ...ast,
      blocks: {
        ...ast.blocks,
        [targetBlockId]: {
          ...targetBlock,
          inputs: {
            ...targetBlock.inputs,
            [targetPortId]: sourceBlockId,
          },
        },
      },
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Detaches a non-root block from the active stack into the detached draft tray (`detachedRootIds`).
 */
export function detachBlockToDraft(ast: ScratchWorkspaceAst, blockId: string): ScratchWorkspaceAst {
  if (blockId === ast.rootHatId) return ast;
  const target = ast.blocks[blockId];
  if (!target) return ast;

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const predId = findPredecessorId(ast, blockId);
  const nextId = target.nextId;

  if (predId && nextBlocks[predId]) {
    const pred = nextBlocks[predId]!;
    if (nextId) {
      nextBlocks[predId] = { ...pred, nextId };
    } else {
      const { nextId: _drop, ...rest } = pred;
      nextBlocks[predId] = rest;
    }
  }

  const { nextId: _dropTargetNext, ...detachedNode } = target;
  nextBlocks[blockId] = detachedNode;

  // Repair downstream input pointers referencing the detached block across active chain
  repairInputReferencesAfterUnlink(ast.rootHatId, nextBlocks, blockId, predId);

  const nextDetached = ast.detachedRootIds.includes(blockId)
    ? ast.detachedRootIds
    : [...ast.detachedRootIds, blockId];

  return {
    ...ast,
    blocks: nextBlocks,
    detachedRootIds: nextDetached,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Removes a non-root block completely from the workspace and repairs stack/port references.
 */
export function removeBlockFromWorkspace(
  ast: ScratchWorkspaceAst,
  blockId: string,
): ScratchWorkspaceAst {
  if (blockId === ast.rootHatId) return ast;
  const target = ast.blocks[blockId];
  if (!target) return ast;

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const predId = findPredecessorId(ast, blockId);
  const nextId = target.nextId;

  if (predId && nextBlocks[predId]) {
    const pred = nextBlocks[predId]!;
    if (nextId) {
      nextBlocks[predId] = { ...pred, nextId };
    } else {
      const { nextId: _drop, ...rest } = pred;
      nextBlocks[predId] = rest;
    }
  }

  delete nextBlocks[blockId];
  repairInputReferencesAfterUnlink(ast.rootHatId, nextBlocks, blockId, predId);

  return {
    ...ast,
    blocks: nextBlocks,
    detachedRootIds: ast.detachedRootIds.filter((id) => id !== blockId),
    updatedAt: new Date().toISOString(),
  };
}

function repairInputReferencesAfterUnlink(
  rootHatId: string,
  blocks: Record<string, ScratchBlockNode>,
  removedId: string,
  fallbackUpstreamId: string | undefined,
): void {
  const activeChainIds: string[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined = rootHatId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const current: ScratchBlockNode | undefined = blocks[cursor];
    if (!current) break;
    activeChainIds.push(current.id);
    cursor = current.nextId;
  }

  const fallbackBlock = fallbackUpstreamId ? blocks[fallbackUpstreamId] : undefined;

  for (const [id, node] of Object.entries(blocks)) {
    let changed = false;
    const nextInputs: Record<string, string | undefined> = { ...node.inputs };
    for (const [portId, boundId] of Object.entries(node.inputs)) {
      if (boundId !== removedId) continue;
      changed = true;
      const spec = BLOCK_CATALOG[node.kind];
      const port = spec.ports.find((p) => p.direction === 'input' && p.portId === portId);
      if (port) {
        // 1. Prefer nearest compatible active upstream block in the active chain before consumer
        const consumerIdx = activeChainIds.indexOf(id);
        const searchEnd = consumerIdx >= 0 ? consumerIdx : activeChainIds.length;
        let reboundId: string | undefined;
        for (let i = searchEnd - 1; i >= 0; i -= 1) {
          const candId = activeChainIds[i];
          if (!candId || candId === id) continue;
          const cand = blocks[candId];
          if (!cand || cand.disabled) continue;
          const candSpec = BLOCK_CATALOG[cand.kind];
          const compatibleOut = candSpec.ports.find(
            (p) => p.direction === 'output' && p.slotType === port.slotType,
          );
          if (!compatibleOut) continue;
          if (port.portId === 'positive_in' && cand.kind !== 'prompt_positive') continue;
          if (port.portId === 'negative_in' && cand.kind !== 'prompt_negative') continue;
          if (port.portId === 'lora_in' && cand.kind !== 'lora_stack_item') continue;
          reboundId = cand.id;
          break;
        }

        // 2. Fallback to immediate predecessor if consumer is detached
        if (!reboundId && fallbackBlock && fallbackBlock.id !== id) {
          const fbSpec = BLOCK_CATALOG[fallbackBlock.kind];
          const compatibleOut = fbSpec.ports.find(
            (p) => p.direction === 'output' && p.slotType === port.slotType,
          );
          if (compatibleOut) {
            reboundId = fallbackBlock.id;
          }
        }

        if (reboundId) {
          nextInputs[portId] = reboundId;
          continue;
        }
      }
      delete nextInputs[portId];
    }
    if (changed) {
      blocks[id] = {
        ...node,
        inputs: nextInputs,
      };
    }
  }
}

/**
 * Updates a parameter on a block while respecting hardware invariants & bidirectional fields.
 */
export function updateBlockParam(
  ast: ScratchWorkspaceAst,
  blockId: string,
  key: string,
  value: BlockParamValue,
): ScratchWorkspaceAst {
  const target = ast.blocks[blockId];
  if (!target) return ast;

  // Hardware red-line 1: VAE tileSize/overlap are permanently locked at 512/64 in UI
  if (
    target.kind === 'vae_unified_codec' &&
    (key === 'tileSize' || key === 'overlap' || key === 'locked512x64')
  ) {
    return ast;
  }

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const nextParams: Record<string, BlockParamValue> = {
    ...target.params,
    [key]: value,
  };

  // Keep Danbooru tags array and comma text synchronized on prompt blocks
  if (target.kind === 'prompt_positive' || target.kind === 'prompt_negative') {
    if (key === 'tags' && Array.isArray(value)) {
      const normalized = normalizeDanbooruTags(
        value.map((v) => String(v)),
        '',
      );
      nextParams.tags = normalized;
      nextParams.text = normalized.join(', ');
    } else if (key === 'text' && typeof value === 'string') {
      const chainArch = inferWorkspaceChainArch(ast);
      if (chainArch === 'illustrious' || target.arch === 'illustrious') {
        nextParams.tags = normalizeDanbooruTags([], value);
      }
    }
  }

  nextBlocks[blockId] = {
    ...target,
    params: nextParams,
  };

  let nextGateMode = ast.gateMode;

  // Synchronize seed across hat and primary sampler
  if (key === 'seed' && typeof value === 'number' && Number.isFinite(value)) {
    const normalizedSeed = Math.max(0, Math.floor(value));
    nextBlocks[blockId] = {
      ...nextBlocks[blockId]!,
      params: { ...nextBlocks[blockId]!.params, seed: normalizedSeed },
    };
    for (const [id, node] of Object.entries(nextBlocks)) {
      if (
        id !== blockId &&
        (node.kind === 'hat_workflow_entry' || node.kind === 'sampler_single_pass')
      ) {
        nextBlocks[id] = {
          ...node,
          params: { ...node.params, seed: normalizedSeed },
        };
      }
    }
  }

  if (target.kind === 'hat_workflow_entry' && key === 'gateMode') {
    if (value === 'auto_run' || value === 'review_first') {
      nextGateMode = value;
    }
  }

  return {
    ...ast,
    gateMode: nextGateMode,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

export function toggleBlockCollapsed(
  ast: ScratchWorkspaceAst,
  blockId: string,
): ScratchWorkspaceAst {
  const target = ast.blocks[blockId];
  if (!target) return ast;
  return {
    ...ast,
    blocks: {
      ...ast.blocks,
      [blockId]: {
        ...target,
        collapsed: !target.collapsed,
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

export function toggleBlockDisabled(
  ast: ScratchWorkspaceAst,
  blockId: string,
): ScratchWorkspaceAst {
  if (blockId === ast.rootHatId) return ast;
  const target = ast.blocks[blockId];
  if (!target) return ast;
  return {
    ...ast,
    blocks: {
      ...ast.blocks,
      [blockId]: {
        ...target,
        disabled: !target.disabled,
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

export function setWorkspaceGateMode(
  ast: ScratchWorkspaceAst,
  gateMode: ExecutionGateMode,
): ScratchWorkspaceAst {
  const rootHat = ast.blocks[ast.rootHatId];
  const nextBlocks = rootHat
    ? {
        ...ast.blocks,
        [rootHat.id]: {
          ...rootHat,
          params: {
            ...rootHat.params,
            gateMode,
          },
        },
      }
    : ast.blocks;

  return {
    ...ast,
    gateMode,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

export function setWorkspaceHardwareTier(
  ast: ScratchWorkspaceAst,
  tier: HardwareTierId,
): ScratchWorkspaceAst {
  const updated = applyHardwareTierToWorkspace(ast, tier);
  return {
    ...updated,
    updatedAt: new Date().toISOString(),
  };
}

export function applyWorkspaceQuickPreset(
  ast: ScratchWorkspaceAst,
  presetId: QuickStylePresetId,
): ScratchWorkspaceAst {
  return buildPresetWorkspaceAst(presetId, {
    gateMode: ast.gateMode,
  });
}

/**
 * One-click automatic remediation for RX 9070 XT BLOCK-level guardrail diagnostics.
 */
export function autoFixGuardrailDiagnostics(
  ast: ScratchWorkspaceAst,
  diagnostics: readonly CompileDiagnostic[],
): ScratchWorkspaceAst {
  let nextAst: ScratchWorkspaceAst = ast;

  for (const diag of diagnostics) {
    if (diag.severity !== 'BLOCK') continue;

    if (diag.code === 'E_RX9070_VAE_TILE_UNSAFE') {
      const nextBlocks: Record<string, ScratchBlockNode> = { ...nextAst.blocks };
      for (const [id, node] of Object.entries(nextBlocks)) {
        if (node.kind === 'vae_unified_codec') {
          nextBlocks[id] = {
            ...node,
            params: {
              ...node.params,
              mode: 'decode_tiled',
              tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
              overlap: RX9070XT_LOCKED_VAE_OVERLAP,
              temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
              temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
              locked512x64: true,
            },
          };
        }
      }
      nextAst = { ...nextAst, blocks: nextBlocks };
    } else if (diag.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER') {
      const detailerTargetId =
        diag.blockId && nextAst.blocks[diag.blockId]?.kind === 'detailer_face_refine'
          ? diag.blockId
          : getActiveChainIds(nextAst).find(
              (id) =>
                nextAst.blocks[id]?.kind === 'detailer_face_refine' &&
                nextAst.blocks[id]?.params.engineMode !== 'zero_sampler_enhance',
            );
      if (detailerTargetId) {
        const detNode = nextAst.blocks[detailerTargetId]!;
        nextAst = {
          ...nextAst,
          blocks: {
            ...nextAst.blocks,
            [detailerTargetId]: {
              ...detNode,
              params: {
                ...detNode.params,
                engineMode: 'zero_sampler_enhance',
              },
            },
          },
        };
      } else {
        const targetId =
          diag.blockId && nextAst.blocks[diag.blockId]?.kind === 'sampler_second_pass_expert'
            ? diag.blockId
            : getActiveChainIds(nextAst).find(
                (id) => nextAst.blocks[id]?.kind === 'sampler_second_pass_expert',
              );
        if (targetId) {
          nextAst = detachBlockToDraft(nextAst, targetId);
        }
      }
    } else if (
      diag.code === 'E_KREA2_CFG_LOCKED' ||
      diag.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'
    ) {
      const nextBlocks: Record<string, ScratchBlockNode> = { ...nextAst.blocks };
      for (const [id, node] of Object.entries(nextBlocks)) {
        if (
          node.kind === 'sampler_single_pass' ||
          node.kind === 'sampler_second_pass_expert'
        ) {
          nextBlocks[id] = {
            ...node,
            params: {
              ...node.params,
              cfg: KREA2_LOCKED_CFG,
              cfgExpertUnlocked: false,
            },
          };
        }
      }
      nextAst = { ...nextAst, blocks: nextBlocks };
    } else if (diag.code === 'E_ARCH_SLOT_MISMATCH') {
      if (diag.blockId && diag.blockId !== nextAst.rootHatId && nextAst.blocks[diag.blockId]) {
        nextAst = detachBlockToDraft(nextAst, diag.blockId);
      }
    } else if (diag.code === 'E_SLOT_TYPE_MISMATCH') {
      if (diag.blockId && nextAst.blocks[diag.blockId]) {
        const block = nextAst.blocks[diag.blockId]!;
        const spec = BLOCK_CATALOG[block.kind];
        const cleanedInputs: Record<string, string | undefined> = {};
        const chainArch = inferWorkspaceChainArch(nextAst);
        for (const [portId, sourceId] of Object.entries(block.inputs)) {
          if (!sourceId) continue;
          const source = nextAst.blocks[sourceId];
          const targetPort = spec.ports.find(
            (p) => p.direction === 'input' && p.portId === portId,
          );
          if (!source || !targetPort) continue;
          const sourceSpec = BLOCK_CATALOG[source.kind];
          const outPort = sourceSpec.ports.find(
            (p) => p.direction === 'output' && p.slotType === targetPort.slotType,
          );
          if (outPort && checkPortCompatibility(outPort, source.arch, targetPort, chainArch).compatible) {
            cleanedInputs[portId] = sourceId;
          }
        }
        const extraParamFixes: Record<string, BlockParamValue> = {};
        if (block.kind === 'controlnet_guidance') {
          const prep = String(block.params.preprocessor ?? '');
          if (prep !== 'none' && prep !== 'canny_native') {
            extraParamFixes.preprocessor = 'canny_native';
          }
          const cnName = String(block.params.controlNetName ?? '').trim();
          if (!cnName.toLowerCase().endsWith('.safetensors')) {
            extraParamFixes.controlNetName =
              chainArch === 'krea2'
                ? 'flux-krea-union-controlnet-fp8.safetensors'
                : 'controlnet-union-sdxl-promax.safetensors';
          }
        } else if (block.kind === 'detailer_face_refine') {
          if (block.params.engineMode === 'impact_pack_yolo') {
            extraParamFixes.engineMode = 'zero_sampler_enhance';
          }
        }
        nextAst = {
          ...nextAst,
          blocks: {
            ...nextAst.blocks,
            [diag.blockId]: {
              ...block,
              params: {
                ...block.params,
                ...extraParamFixes,
              },
              inputs: cleanedInputs,
            },
          },
        };
      }
    }
  }

  return {
    ...nextAst,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Formats a concise human-readable architecture pill label.
 */
export function getArchBadgeText(arch: ModelArch): string {
  if (arch === 'krea2') return 'KREA 2 · 自然语言';
  if (arch === 'illustrious') return 'ILLUSTRIOUS · TAGS';
  return 'UNIVERSAL · 通用';
}

export function getArchFullLabel(arch: ModelArch): string {
  return ARCH_LABEL_ZH_MAP[arch];
}
