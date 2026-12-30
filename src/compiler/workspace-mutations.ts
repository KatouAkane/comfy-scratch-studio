import {
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockParamValue,
  type GallerySendToInputTarget,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';

const TRANSIENT_BLOCK_PARAM_KEYS = new Set([
  'maskFrozenPath',
  'imageFrozenPath',
  'maskMeasuredSource',
  'imageMeasuredSource',
  'maskFingerprint',
  'imageFingerprint',
  'expectedLoraSha256',
]);

export function walkActiveStackIds(ast: ScratchWorkspaceAst): string[] {
  const ids: string[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined = ast.rootHatId;
  while (cursor && !visited.has(cursor)) {
    const node: ScratchBlockNode | undefined = ast.blocks[cursor];
    if (!node) break;
    visited.add(cursor);
    ids.push(cursor);
    cursor = node.nextId;
  }
  return ids;
}

/**
 * Strips host-private frozen snapshot paths & verification fingerprints from a workspace AST
 * before saving to persistent gallery/presets or restoring to canvas.
 */
export function stripTransientWorkspaceFields(
  ast: ScratchWorkspaceAst,
  options?: {
    readonly forceReviewFirst?: boolean;
    readonly updatedAt?: string;
  },
): ScratchWorkspaceAst {
  const forceReviewFirst = options?.forceReviewFirst !== false;
  const blocks: Record<string, ScratchBlockNode> = {};
  for (const [id, block] of Object.entries(ast.blocks)) {
    const cleanedParams: Record<string, BlockParamValue> = {};
    for (const [k, v] of Object.entries(block.params)) {
      if (TRANSIENT_BLOCK_PARAM_KEYS.has(k)) {
        continue;
      }
      cleanedParams[k] = v;
    }
    if (id === ast.rootHatId && forceReviewFirst) {
      cleanedParams.gateMode = 'review_first';
    }
    blocks[id] = {
      ...block,
      params: cleanedParams,
      inputs: { ...block.inputs },
    };
  }
  return {
    ...ast,
    gateMode: forceReviewFirst ? 'review_first' : ast.gateMode,
    blocks,
    detachedRootIds: [...ast.detachedRootIds],
    updatedAt: options?.updatedAt ?? ast.updatedAt,
  };
}

/**
 * Extracts the primary reference input image relative path (under ComfyUI-Shared/input)
 * from an active workflow containing Inpaint / Img2Img / ControlNet / FaceDetailer input sources.
 */
export function extractWorkspaceReferenceInputPath(ast: ScratchWorkspaceAst): string | null {
  const activeIds = walkActiveStackIds(ast);
  const activeBlocks = activeIds
    .map((id) => ast.blocks[id])
    .filter((b): b is ScratchBlockNode => Boolean(b && !b.disabled));

  const pickSafe = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.includes('..') ||
      trimmed.includes('\0') ||
      /^[a-zA-Z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\')
    ) {
      return null;
    }
    return trimmed;
  };

  for (const b of activeBlocks) {
    if (b.kind === 'image_load_inpaint_mask') {
      const ref = pickSafe(b.params.imagePath) ?? pickSafe(b.params.maskPath);
      if (ref) return ref;
    }
  }
  for (const b of activeBlocks) {
    if (b.kind === 'image_load_img2img') {
      const ref = pickSafe(b.params.imagePath);
      if (ref) return ref;
    }
  }
  for (const b of activeBlocks) {
    if (b.kind === 'controlnet_guidance') {
      const ref = pickSafe(b.params.imagePath);
      if (ref) return ref;
    }
  }
  for (const b of activeBlocks) {
    if (b.kind === 'detailer_face_refine') {
      const ref = pickSafe(b.params.referenceImagePath) ?? pickSafe(b.params.imagePath);
      if (ref) return ref;
    }
  }
  return null;
}

/**
 * Locks active single-pass sampler seed to a concrete value (e.g., when restoring a gallery artwork with seed lock).
 */
export function applyLockedSeedToWorkspace(
  ast: ScratchWorkspaceAst,
  seed: number,
  nowIso?: string,
): ScratchWorkspaceAst {
  const normalizedSeed = Math.max(0, Math.trunc(seed));
  const activeIds = walkActiveStackIds(ast);
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  for (const id of activeIds) {
    const block = nextBlocks[id];
    if (!block || block.disabled) continue;
    if (block.kind === 'sampler_single_pass') {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          seed: normalizedSeed,
        },
      };
    }
  }
  return {
    ...ast,
    blocks: nextBlocks,
    updatedAt: nowIso ?? new Date().toISOString(),
  };
}

function generateBlockIdWithPrefix(
  blocks: Readonly<Record<string, ScratchBlockNode>>,
  prefix: string,
): string {
  let idx = 1;
  while (blocks[`${prefix}_${idx}`]) {
    idx += 1;
  }
  return `${prefix}_${idx}`;
}

function removeBlockKindFromWorkspaceMap(
  blocks: Record<string, ScratchBlockNode>,
  rootHatId: string,
  detachedRootIds: readonly string[],
  kindToRemove: BlockKind,
): {
  readonly removedIds: string[];
  readonly nextDetachedRootIds: string[];
} {
  const removedIds: string[] = [];
  const removedSet = new Set<string>();

  for (const [id, block] of Object.entries(blocks)) {
    if (block.kind === kindToRemove && id !== rootHatId) {
      removedIds.push(id);
      removedSet.add(id);
    }
  }
  if (removedIds.length === 0) {
    return { removedIds, nextDetachedRootIds: [...detachedRootIds] };
  }

  // Unlink every removed block cleanly from stack chains
  for (const [id, block] of Object.entries(blocks)) {
    if (removedSet.has(id)) continue;
    let nextCursor: string | undefined = block.nextId;
    const guard = new Set<string>();
    while (nextCursor !== undefined && removedSet.has(nextCursor) && !guard.has(nextCursor)) {
      guard.add(nextCursor);
      nextCursor = blocks[nextCursor]?.nextId;
    }
    const nextInputs: Record<string, string> = {};
    for (const [portId, sourceId] of Object.entries(block.inputs)) {
      if (typeof sourceId === 'string' && !removedSet.has(sourceId)) {
        nextInputs[portId] = sourceId;
      }
    }
    const nextNode: ScratchBlockNode = {
      ...block,
      inputs: nextInputs,
    };
    if (nextCursor) {
      blocks[id] = { ...nextNode, nextId: nextCursor };
    } else {
      const { nextId: _drop, ...withoutNext } = nextNode;
      blocks[id] = withoutNext;
    }
  }

  for (const id of removedIds) {
    delete blocks[id];
  }

  return {
    removedIds,
    nextDetachedRootIds: detachedRootIds.filter((id) => !removedSet.has(id)),
  };
}

function findPredecessorInChain(
  blocks: Readonly<Record<string, ScratchBlockNode>>,
  chainIds: readonly string[],
  targetId: string,
): string | null {
  const idx = chainIds.indexOf(targetId);
  if (idx <= 0) return null;
  return chainIds[idx - 1] ?? null;
}

export interface MountInputImageParams {
  readonly target: GallerySendToInputTarget;
  readonly relativePath: string;
  readonly targetBlockId?: string | null;
  readonly frozenRelPath?: string | null;
  readonly maskPath?: string;
  readonly maskAreaKnown?: boolean;
  readonly maskAreaRatio?: number | null;
  readonly maskFingerprint?: string;
  readonly maskFrozenPath?: string;
  readonly nowIso?: string;
}

export interface MountInputImageResult {
  readonly workspace: ScratchWorkspaceAst;
  readonly mountedBlockId: string;
  readonly removedBlockIds: readonly string[];
}

/**
 * Mounts or updates an `image_load_img2img`, `image_load_inpaint_mask`, or `controlnet_guidance`
 * block on the active workspace chain, automatically resolving Img2Img <-> Inpaint mutual-exclusion
 * conflicts and keeping all required ports cleanly wired.
 */
export function mountInputImageIntoWorkspace(
  ast: ScratchWorkspaceAst,
  params: MountInputImageParams,
): MountInputImageResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const blocks: Record<string, ScratchBlockNode> = {};
  for (const [id, node] of Object.entries(ast.blocks)) {
    blocks[id] = {
      ...node,
      params: { ...node.params },
      inputs: { ...node.inputs },
    };
  }
  let detachedRootIds = [...ast.detachedRootIds];
  let removedBlockIds: string[] = [];

  if (params.target === 'img2img') {
    const cleaned = removeBlockKindFromWorkspaceMap(
      blocks,
      ast.rootHatId,
      detachedRootIds,
      'image_load_inpaint_mask',
    );
    removedBlockIds = cleaned.removedIds;
    detachedRootIds = cleaned.nextDetachedRootIds;
  } else if (params.target === 'inpaint') {
    const cleaned = removeBlockKindFromWorkspaceMap(
      blocks,
      ast.rootHatId,
      detachedRootIds,
      'image_load_img2img',
    );
    removedBlockIds = cleaned.removedIds;
    detachedRootIds = cleaned.nextDetachedRootIds;
  }

  const workingAst: ScratchWorkspaceAst = {
    ...ast,
    blocks,
    detachedRootIds,
  };
  const chainIds = walkActiveStackIds(workingAst);
  const chainNodes = chainIds
    .map((id) => blocks[id])
    .filter((b): b is ScratchBlockNode => Boolean(b));
  const chainArch = inferWorkspaceChainArch(workingAst);

  const loaderBlock = chainNodes.find(
    (b) => !b.disabled && (b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader'),
  );
  const promptPosBlock = chainNodes.find((b) => !b.disabled && b.kind === 'prompt_positive');
  const latentBlock = chainNodes.find((b) => !b.disabled && b.kind === 'latent_canvas_size');
  const samplerBlock = chainNodes.find((b) => !b.disabled && b.kind === 'sampler_single_pass');

  const insertAfter = (anchorId: string, newNode: ScratchBlockNode): void => {
    const anchor = blocks[anchorId];
    if (!anchor) {
      blocks[newNode.id] = newNode;
      return;
    }
    const prevNext = anchor.nextId;
    blocks[anchorId] = {
      ...anchor,
      nextId: newNode.id,
    };
    blocks[newNode.id] = prevNext ? { ...newNode, nextId: prevNext } : newNode;
  };

  if (params.target === 'img2img') {
    const existing = chainNodes.find((b) => b.kind === 'image_load_img2img');
    const blockId = existing ? existing.id : generateBlockIdWithPrefix(blocks, 'img2img');
    const nextParams: Record<string, BlockParamValue> = {
      ...(existing ? existing.params : BLOCK_CATALOG.image_load_img2img.defaultParams),
      imagePath: params.relativePath,
      imageFrozenPath: params.frozenRelPath ?? '',
      imageMeasuredSource: params.frozenRelPath ? params.relativePath : '',
    };
    const nextInputs: Record<string, string> = {
      ...(existing ? existing.inputs : {}),
      ...(loaderBlock ? { vae_in: loaderBlock.id } : {}),
    };

    if (existing) {
      blocks[blockId] = {
        ...existing,
        disabled: false,
        params: nextParams,
        inputs: nextInputs,
      };
    } else {
      const anchorId =
        latentBlock?.id ??
        (samplerBlock ? findPredecessorInChain(blocks, chainIds, samplerBlock.id) : null) ??
        promptPosBlock?.id ??
        loaderBlock?.id ??
        ast.rootHatId;
      insertAfter(anchorId, {
        id: blockId,
        kind: 'image_load_img2img',
        category: BLOCK_CATALOG.image_load_img2img.category,
        arch: 'universal',
        params: nextParams,
        inputs: nextInputs,
      });
    }

    if (samplerBlock) {
      const curSampler = blocks[samplerBlock.id]!;
      blocks[samplerBlock.id] = {
        ...curSampler,
        inputs: {
          ...curSampler.inputs,
          latent_in: blockId,
        },
      };
    }

    return {
      workspace: {
        ...ast,
        blocks,
        detachedRootIds,
        updatedAt: nowIso,
      },
      mountedBlockId: blockId,
      removedBlockIds,
    };
  }

  if (params.target === 'inpaint') {
    const requestedTarget =
      params.targetBlockId && blocks[params.targetBlockId]?.kind === 'image_load_inpaint_mask'
        ? blocks[params.targetBlockId]
        : undefined;
    const requestedInChain = Boolean(requestedTarget && chainIds.includes(requestedTarget.id));
    let existing = requestedInChain
      ? requestedTarget
      : chainNodes.find((b) => b.kind === 'image_load_inpaint_mask');

    // Adopt a detached `targetBlockId` cleanly into the active stack (with zero leftover detached duplicate)
    let adoptedDetachedNode: ScratchBlockNode | undefined;
    if (requestedTarget && !requestedInChain) {
      adoptedDetachedNode = requestedTarget;
      const detachedSuccessor = requestedTarget.nextId;
      for (const [id, node] of Object.entries(blocks)) {
        if (id === requestedTarget.id) continue;
        if (node.nextId === requestedTarget.id) {
          if (detachedSuccessor) {
            blocks[id] = { ...node, nextId: detachedSuccessor };
          } else {
            const { nextId: _drop, ...withoutNext } = node;
            blocks[id] = withoutNext;
          }
        }
      }
      detachedRootIds = detachedRootIds.flatMap((rootId) => {
        if (rootId !== requestedTarget.id) return [rootId];
        return detachedSuccessor && blocks[detachedSuccessor] ? [detachedSuccessor] : [];
      });
      if (existing && existing.id !== requestedTarget.id) {
        const prevExistingId = existing.id;
        delete blocks[requestedTarget.id];
        const cleanedOther = removeBlockKindFromWorkspaceMap(
          blocks,
          ast.rootHatId,
          detachedRootIds,
          'image_load_inpaint_mask',
        );
        removedBlockIds = [...removedBlockIds, ...cleanedOther.removedIds];
        detachedRootIds = cleanedOther.nextDetachedRootIds;
        if (prevExistingId) {
          existing = undefined;
        }
      }
    }

    const baseNode = existing ?? adoptedDetachedNode;
    const blockId = baseNode ? baseNode.id : generateBlockIdWithPrefix(blocks, 'inpaint');
    const effectiveMaskPath = params.maskPath ?? '';
    const maskKnown = params.maskAreaKnown === true;
    const ratio =
      typeof params.maskAreaRatio === 'number' && Number.isFinite(params.maskAreaRatio)
        ? Math.max(0, Math.min(1, params.maskAreaRatio))
        : 0;
    const nextParams: Record<string, BlockParamValue> = {
      ...(baseNode ? baseNode.params : BLOCK_CATALOG.image_load_inpaint_mask.defaultParams),
      imagePath: params.relativePath,
      maskPath: effectiveMaskPath,
      maskAreaKnown: maskKnown,
      maskAreaRatio: ratio,
      maskMeasuredSource: maskKnown ? effectiveMaskPath || params.relativePath : '',
      maskFingerprint: params.maskFingerprint ?? '',
      maskFrozenPath: params.maskFrozenPath ?? '',
      imageFrozenPath: params.frozenRelPath ?? '',
    };
    const nextInputs: Record<string, string> = {
      ...(baseNode ? baseNode.inputs : {}),
      ...(loaderBlock ? { vae_in: loaderBlock.id } : {}),
    };

    if (existing) {
      blocks[blockId] = {
        ...existing,
        disabled: false,
        params: nextParams,
        inputs: nextInputs,
      };
    } else {
      const activeChainAfterClean = walkActiveStackIds({
        ...ast,
        blocks,
        detachedRootIds,
      });
      const anchorId =
        (latentBlock && blocks[latentBlock.id] ? latentBlock.id : null) ??
        (samplerBlock && blocks[samplerBlock.id]
          ? findPredecessorInChain(blocks, activeChainAfterClean, samplerBlock.id)
          : null) ??
        (promptPosBlock && blocks[promptPosBlock.id] ? promptPosBlock.id : null) ??
        (loaderBlock && blocks[loaderBlock.id] ? loaderBlock.id : null) ??
        ast.rootHatId;
      insertAfter(anchorId, {
        id: blockId,
        kind: 'image_load_inpaint_mask',
        category: BLOCK_CATALOG.image_load_inpaint_mask.category,
        arch: 'universal',
        params: nextParams,
        inputs: nextInputs,
      });
    }

    // Restore sampler latent_in to active latent_canvas_size if img2img was just removed
    if (samplerBlock && latentBlock) {
      const curSampler = blocks[samplerBlock.id]!;
      if (!curSampler.inputs.latent_in || !blocks[curSampler.inputs.latent_in]) {
        blocks[samplerBlock.id] = {
          ...curSampler,
          inputs: {
            ...curSampler.inputs,
            latent_in: latentBlock.id,
          },
        };
      }
    }

    return {
      workspace: {
        ...ast,
        blocks,
        detachedRootIds,
        updatedAt: nowIso,
      },
      mountedBlockId: blockId,
      removedBlockIds,
    };
  }

  // target === 'controlnet'
  const existing = chainNodes.find((b) => b.kind === 'controlnet_guidance');
  const blockId = existing ? existing.id : generateBlockIdWithPrefix(blocks, 'controlnet');
  const defaultCnModel =
    chainArch === 'krea2'
      ? 'flux-krea-union-controlnet-fp8.safetensors'
      : 'controlnet-union-sdxl-promax.safetensors';
  const nextParams: Record<string, BlockParamValue> = {
    ...(existing ? existing.params : BLOCK_CATALOG.controlnet_guidance.defaultParams),
    ...(!existing ? { controlNetName: defaultCnModel } : {}),
    imagePath: params.relativePath,
    imageFrozenPath: params.frozenRelPath ?? '',
    imageMeasuredSource: params.frozenRelPath ? params.relativePath : '',
  };
  const nextInputs: Record<string, string> = {
    ...(existing ? existing.inputs : {}),
    ...(promptPosBlock ? { positive_in: promptPosBlock.id } : {}),
  };

  if (existing) {
    blocks[blockId] = {
      ...existing,
      disabled: false,
      params: nextParams,
      inputs: nextInputs,
    };
  } else {
    const anchorId = promptPosBlock?.id ?? loaderBlock?.id ?? ast.rootHatId;
    insertAfter(anchorId, {
      id: blockId,
      kind: 'controlnet_guidance',
      category: BLOCK_CATALOG.controlnet_guidance.category,
      arch: 'universal',
      params: nextParams,
      inputs: nextInputs,
    });
  }

  // Ensure downstream samplers read positive conditioning through ControlNet
  for (const id of Object.keys(blocks)) {
    const node = blocks[id];
    if (!node) continue;
    if (node.kind === 'sampler_single_pass' || node.kind === 'sampler_second_pass_expert') {
      blocks[id] = {
        ...node,
        inputs: {
          ...node.inputs,
          positive_in: blockId,
        },
      };
    }
  }

  return {
    workspace: {
      ...ast,
      blocks,
      detachedRootIds,
      updatedAt: nowIso,
    },
    mountedBlockId: blockId,
    removedBlockIds,
  };
}
