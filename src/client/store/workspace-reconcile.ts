import type {
  BlockParamValue,
  ExecutionGateMode,
  ScratchBlockNode,
  ScratchWorkspaceAst,
} from '../../shared/index.js';
import type { WorkspaceReconcileResult } from './studio-types.js';

function stableValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableValuesEqual(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => stableValuesEqual(objA[k], objB[k]));
  }
  return false;
}

/**
 * W3R-03 / W3R-09: Deterministic 3-way AST diff replay from the original edit baseline.
 * Replays ONLY the concrete block/field mutations made locally on top of `host`, preserving
 * the other side's edits on different blocks/fields and NEVER relaxing Host's `review_first` gate.
 * Reports exact `conflictingFields` whenever both sides modified the same field to different values.
 */
export function reconcileWorkspaceEditsFromBaseline(
  base: ScratchWorkspaceAst,
  local: ScratchWorkspaceAst,
  host: ScratchWorkspaceAst,
  options?: { readonly forceHostReviewFirst?: boolean },
): WorkspaceReconcileResult {
  if (
    base.workspaceId !== host.workspaceId ||
    local.workspaceId !== host.workspaceId ||
    base.rootHatId !== host.rootHatId ||
    local.rootHatId !== host.rootHatId
  ) {
    return { ok: false, conflictingFields: ['workspace.identity'] };
  }

  const conflictingFields: string[] = [];

  // 1. Resolve gateMode (never relax an authoritative Host review_first lock!)
  let mergedGateMode: ExecutionGateMode = host.gateMode;
  const localGateChanged = local.gateMode !== base.gateMode;
  const hostGateChanged = host.gateMode !== base.gateMode;
  if (options?.forceHostReviewFirst && host.gateMode === 'review_first') {
    mergedGateMode = 'review_first';
  } else if (host.gateMode === 'review_first') {
    if (localGateChanged && local.gateMode === 'auto_run') {
      conflictingFields.push('workspace.gateMode');
    }
    mergedGateMode = 'review_first';
  } else if (localGateChanged && !hostGateChanged) {
    mergedGateMode = local.gateMode;
  } else if (localGateChanged && hostGateChanged && local.gateMode !== host.gateMode) {
    conflictingFields.push('workspace.gateMode');
  }

  // 2. Resolve top-level title & detachedRootIds
  let mergedTitle = host.title;
  const localTitleChanged = local.title !== base.title;
  const hostTitleChanged = host.title !== base.title;
  if (localTitleChanged && !hostTitleChanged) {
    mergedTitle = local.title;
  } else if (localTitleChanged && hostTitleChanged && local.title !== host.title) {
    conflictingFields.push('workspace.title');
  }

  let mergedDetached = host.detachedRootIds;
  const localDetachedChanged = !stableValuesEqual(local.detachedRootIds, base.detachedRootIds);
  const hostDetachedChanged = !stableValuesEqual(host.detachedRootIds, base.detachedRootIds);
  if (localDetachedChanged && !hostDetachedChanged) {
    mergedDetached = [...local.detachedRootIds];
  } else if (
    localDetachedChanged &&
    hostDetachedChanged &&
    !stableValuesEqual(local.detachedRootIds, host.detachedRootIds)
  ) {
    conflictingFields.push('workspace.detachedRootIds');
  }

  // 3. 3-way merge every block and parameter key across union of block IDs
  const allBlockIds = new Set<string>([
    ...Object.keys(base.blocks),
    ...Object.keys(local.blocks),
    ...Object.keys(host.blocks),
  ]);
  const mergedBlocks: Record<string, ScratchBlockNode> = {};

  for (const id of allBlockIds) {
    const baseBlk = base.blocks[id];
    const localBlk = local.blocks[id];
    const hostBlk = host.blocks[id];

    if (!baseBlk) {
      if (localBlk && !hostBlk) {
        mergedBlocks[id] = localBlk;
      } else if (!localBlk && hostBlk) {
        mergedBlocks[id] = hostBlk;
      } else if (localBlk && hostBlk) {
        if (stableValuesEqual(localBlk, hostBlk)) {
          mergedBlocks[id] = hostBlk;
        } else {
          conflictingFields.push(`blocks.${id}`);
        }
      }
      continue;
    }

    if (!localBlk && !hostBlk) {
      continue;
    }
    if (!localBlk && hostBlk) {
      if (!stableValuesEqual(baseBlk, hostBlk)) {
        conflictingFields.push(`blocks.${id}`);
      }
      continue;
    }
    if (localBlk && !hostBlk) {
      if (!stableValuesEqual(baseBlk, localBlk)) {
        conflictingFields.push(`blocks.${id}`);
      }
      continue;
    }

    // Present in base, local, and host: merge scalar fields, inputs, and params individually
    const b = baseBlk;
    const l = localBlk!;
    const h = hostBlk!;

    const mergeField = <T,>(fieldName: string, bv: T, lv: T, hv: T): T => {
      const lc = !stableValuesEqual(lv, bv);
      const hc = !stableValuesEqual(hv, bv);
      if (lc && !hc) return lv;
      if (!lc) return hv;
      if (stableValuesEqual(lv, hv)) return hv;
      conflictingFields.push(`blocks.${id}.${fieldName}`);
      return hv;
    };

    const mergedKind = mergeField('kind', b.kind, l.kind, h.kind);
    const mergedCategory = mergeField('category', b.category, l.category, h.category);
    const mergedArch = mergeField('arch', b.arch, l.arch, h.arch);
    const mergedCollapsed = mergeField('collapsed', b.collapsed, l.collapsed, h.collapsed);
    const mergedDisabled = mergeField('disabled', b.disabled, l.disabled, h.disabled);
    const mergedNextId = mergeField('nextId', b.nextId, l.nextId, h.nextId);

    const inputKeys = new Set<string>([
      ...Object.keys(b.inputs),
      ...Object.keys(l.inputs),
      ...Object.keys(h.inputs),
    ]);
    const mergedInputs: Record<string, string | undefined> = {};
    for (const k of inputKeys) {
      const val = mergeField(`inputs.${k}`, b.inputs[k], l.inputs[k], h.inputs[k]);
      if (val !== undefined) {
        mergedInputs[k] = val;
      }
    }

    const paramKeys = new Set<string>([
      ...Object.keys(b.params),
      ...Object.keys(l.params),
      ...Object.keys(h.params),
    ]);
    const mergedParams: Record<string, BlockParamValue> = {};
    for (const k of paramKeys) {
      if (id === host.rootHatId && k === 'gateMode') {
        mergedParams[k] = mergedGateMode;
        continue;
      }
      const bv = b.params[k];
      const lv = l.params[k];
      const hv = h.params[k];
      const lc = !stableValuesEqual(lv, bv);
      const hc = !stableValuesEqual(hv, bv);
      if (lc && !hc) {
        if (lv !== undefined) mergedParams[k] = lv;
      } else if (!lc) {
        if (hv !== undefined) mergedParams[k] = hv;
      } else if (stableValuesEqual(lv, hv)) {
        if (hv !== undefined) mergedParams[k] = hv;
      } else {
        conflictingFields.push(`blocks.${id}.params.${k}`);
        if (hv !== undefined) mergedParams[k] = hv;
      }
    }

    mergedBlocks[id] = {
      id,
      kind: mergedKind,
      category: mergedCategory,
      arch: mergedArch,
      ...(mergedCollapsed !== undefined ? { collapsed: mergedCollapsed } : {}),
      ...(mergedDisabled !== undefined ? { disabled: mergedDisabled } : {}),
      params: mergedParams,
      inputs: mergedInputs,
      ...(mergedNextId !== undefined ? { nextId: mergedNextId } : {}),
    };
  }

  if (conflictingFields.length > 0) {
    return { ok: false, conflictingFields };
  }

  return {
    ok: true,
    mergedWorkspace: {
      schemaVersion: 1,
      workspaceId: host.workspaceId,
      title: mergedTitle,
      gateMode: mergedGateMode,
      rootHatId: host.rootHatId,
      blocks: mergedBlocks,
      detachedRootIds: mergedDetached,
      updatedAt: new Date().toISOString(),
    },
    conflictingFields: [],
  };
}
