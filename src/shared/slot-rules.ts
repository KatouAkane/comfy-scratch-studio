import { BLOCK_CATALOG } from './catalog.js';
import type {
  BlockModuleCategory,
  BlockPortSpec,
  CompileDiagnostic,
  ModelArch,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  UnifiedSlotType,
} from './types.js';

export const SLOT_GLYPH_MAP: Readonly<Record<UnifiedSlotType, string>> = {
  MODEL_PIPE: '◆',
  LORA_CHAIN: '◈',
  CONDITIONING_TEXT: '●',
  LATENT_TENSOR: '▣',
  VAE_UNIFIED: '⬡',
  IMAGE_PIXELS: '▲',
  MASK_ALPHA: '◐',
};

export const SLOT_LABEL_ZH_MAP: Readonly<Record<UnifiedSlotType, string>> = {
  MODEL_PIPE: '模型流 ◆',
  LORA_CHAIN: 'LoRA 修饰链 ◈',
  CONDITIONING_TEXT: '提示词条件 ●',
  LATENT_TENSOR: '潜空间张量 ▣',
  VAE_UNIFIED: '翡翠绿统一 VAE ⬡',
  IMAGE_PIXELS: 'RGB 像素图像 ▲',
  MASK_ALPHA: '重绘遮罩 ◐',
};

export const SLOT_CATEGORY_MAP: Readonly<Record<UnifiedSlotType, BlockModuleCategory>> = {
  MODEL_PIPE: 'model',
  LORA_CHAIN: 'lora',
  CONDITIONING_TEXT: 'conditioning',
  LATENT_TENSOR: 'sampler',
  VAE_UNIFIED: 'vae',
  IMAGE_PIXELS: 'image_io',
  MASK_ALPHA: 'image_io',
};

export const ARCH_LABEL_ZH_MAP: Readonly<Record<ModelArch, string>> = {
  flux: 'FLUX.1 (Dev / Schnell / Kontext)',
  krea2: 'Krea 2 Turbo (自然语言)',
  illustrious: 'Illustrious (SDXL / Danbooru)',
  universal: '通用 (Universal)',
};

export interface SlotSnapCheckResult {
  readonly compatible: boolean;
  readonly ruleCode?: 'E_SLOT_TYPE_MISMATCH' | 'E_ARCH_SLOT_MISMATCH';
  readonly reasonZh?: string;
}

/**
 * Checks whether a block/asset of `sourceArch` is compatible with a port's `acceptedArch`
 * and an optional active workflow chain architecture (`krea2` vs `illustrious` are strictly isolated).
 */
export function areArchitecturesCompatible(
  sourceArch: ModelArch,
  acceptedArch: readonly ModelArch[],
  activeChainArch?: ModelArch,
): boolean {
  if (
    activeChainArch !== undefined &&
    activeChainArch !== 'universal' &&
    sourceArch !== 'universal' &&
    sourceArch !== activeChainArch
  ) {
    return false;
  }

  if (sourceArch === 'universal') {
    return acceptedArch.length > 0;
  }

  if (acceptedArch.includes(sourceArch)) {
    return true;
  }

  return acceptedArch.includes('universal');
}

/**
 * Validates connecting an output port on a source block to an input port on a target block.
 */
export function checkPortCompatibility(
  sourcePort: BlockPortSpec,
  sourceArch: ModelArch,
  targetPort: BlockPortSpec,
  activeChainArch?: ModelArch,
): SlotSnapCheckResult {
  if (sourcePort.direction !== 'output' || targetPort.direction !== 'input') {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `槽口方向不匹配：只能将输出槽口连接到输入槽口（当前 ${sourcePort.direction} → ${targetPort.direction}）。`,
    };
  }

  if (sourcePort.slotType !== targetPort.slotType) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `槽口类型不匹配：无法将「${SLOT_LABEL_ZH_MAP[sourcePort.slotType]}」接入「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」槽口。`,
    };
  }

  if (!areArchitecturesCompatible(sourceArch, targetPort.acceptedArch, activeChainArch)) {
    const chainLabel =
      activeChainArch && activeChainArch !== 'universal'
        ? ARCH_LABEL_ZH_MAP[activeChainArch]
        : targetPort.acceptedArch.map((a) => ARCH_LABEL_ZH_MAP[a]).join(' / ');
    return {
      compatible: false,
      ruleCode: 'E_ARCH_SLOT_MISMATCH',
      reasonZh: `架构隔离：${ARCH_LABEL_ZH_MAP[sourceArch]} 资产不可混入 ${chainLabel} 积木链。`,
    };
  }

  return { compatible: true };
}

/**
 * Validates vertically snapping `lowerBlock` beneath `upperBlock` via Scratch notch/tab geometry.
 */
export function canStackBlocks(
  upperBlock: ScratchBlockNode,
  lowerBlock: ScratchBlockNode,
  activeChainArch?: ModelArch,
): SlotSnapCheckResult {
  const upperSpec = BLOCK_CATALOG[upperBlock.kind];
  const lowerSpec = BLOCK_CATALOG[lowerBlock.kind];

  if (!upperSpec.hasBottomTab) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `积木「${upperSpec.titleZh}」为终端输出块（底部平封），下方不能继续拼接积木。`,
    };
  }

  if (!lowerSpec.hasTopNotch) {
    return {
      compatible: false,
      ruleCode: 'E_SLOT_TYPE_MISMATCH',
      reasonZh: `积木「${lowerSpec.titleZh}」为工作流顶帽块，不能拼接在其他积木下方。`,
    };
  }

  const effectiveChainArch =
    activeChainArch && activeChainArch !== 'universal'
      ? activeChainArch
      : upperBlock.arch !== 'universal'
        ? upperBlock.arch
        : undefined;

  if (
    effectiveChainArch !== undefined &&
    lowerBlock.arch !== 'universal' &&
    lowerBlock.arch !== effectiveChainArch
  ) {
    return {
      compatible: false,
      ruleCode: 'E_ARCH_SLOT_MISMATCH',
      reasonZh: `架构隔离：${ARCH_LABEL_ZH_MAP[lowerBlock.arch]} 积木不可拼接至 ${ARCH_LABEL_ZH_MAP[effectiveChainArch]} 工作流链。`,
    };
  }

  return { compatible: true };
}

/**
 * Infers the dominant concrete architecture (`krea2` or `illustrious`) along the active chain starting at `rootHatId`.
 */
export function inferWorkspaceChainArch(ast: ScratchWorkspaceAst): ModelArch {
  const visited = new Set<string>();
  let currentId: string | undefined = ast.rootHatId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node: ScratchBlockNode | undefined = ast.blocks[currentId];
    if (!node) break;
    if (node.kind === 'model_flux_loader') return 'flux';
    if (node.kind === 'model_krea2_loader') return 'krea2';
    if (node.kind === 'model_illustrious_loader') return 'illustrious';
    currentId = node.nextId;
  }

  const root = ast.blocks[ast.rootHatId];
  return root ? root.arch : 'universal';
}

/**
 * Validates vertical stacking and explicit port bindings across the active chain of a workspace AST.
 */
export function validateWorkspaceSlotConnections(ast: ScratchWorkspaceAst): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const chainArch = inferWorkspaceChainArch(ast);
  const visited = new Set<string>();
  let currentId: string | undefined = ast.rootHatId;

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node: ScratchBlockNode | undefined = ast.blocks[currentId];
    if (!node) break;

    if (node.disabled) {
      currentId = node.nextId;
      continue;
    }

    const nodeSpec = BLOCK_CATALOG[node.kind];

    // Check architecture isolation of this active block against the dominant model architecture
    if (chainArch !== 'universal' && node.arch !== 'universal' && node.arch !== chainArch) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: node.id,
        messageZh: `架构隔离：积木「${nodeSpec.titleZh}」(${ARCH_LABEL_ZH_MAP[node.arch]}) 与当前主底座 ${ARCH_LABEL_ZH_MAP[chainArch]} 冲突。`,
        remediationZh: `请替换为匹配 ${ARCH_LABEL_ZH_MAP[chainArch]} 的积木，或切换工作流主底座。`,
      });
    }

    // Check explicit input port bindings
    for (const [portId, sourceBlockId] of Object.entries(node.inputs)) {
      if (!sourceBlockId) continue;
      const targetPort = nodeSpec.ports.find((p) => p.direction === 'input' && p.portId === portId);
      const sourceNode = ast.blocks[sourceBlockId];
      if (!targetPort) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `未知槽口绑定：积木「${nodeSpec.titleZh}」不存在输入槽口「${portId}」。`,
          remediationZh: '请移除无效槽口连线并重新磁吸吸附。',
        });
        continue;
      }
      if (!sourceNode) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `悬空槽口引用：输入槽口「${targetPort.labelZh}」指向不存在的积木 ID「${sourceBlockId}」。`,
          remediationZh: '请将有效积木重新吸附至该槽口。',
        });
        continue;
      }

      const sourceSpec = BLOCK_CATALOG[sourceNode.kind];
      const matchingOutputPort =
        sourceSpec.ports.find((p) => p.direction === 'output' && p.slotType === targetPort.slotType) ??
        sourceSpec.ports.find((p) => p.direction === 'output');

      if (!matchingOutputPort) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `槽口类型不匹配：积木「${sourceSpec.titleZh}」没有可连接到「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」的输出槽口。`,
          remediationZh: `请拖入输出为「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」的兼容积木。`,
        });
        continue;
      }

      const check = checkPortCompatibility(matchingOutputPort, sourceNode.arch, targetPort, chainArch);
      if (!check.compatible && check.ruleCode) {
        diagnostics.push({
          code: check.ruleCode,
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: check.reasonZh ?? '槽口连接不兼容。',
          remediationZh:
            check.ruleCode === 'E_ARCH_SLOT_MISMATCH'
              ? `请仅连接与 ${ARCH_LABEL_ZH_MAP[chainArch]} 兼容的底座、LoRA 与 VAE 积木。`
              : `请仅将「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」类型输出接入该槽口。`,
        });
      }
    }

    // Check vertical stacking with next block
    if (node.nextId) {
      const nextNode = ast.blocks[node.nextId];
      if (nextNode && !nextNode.disabled) {
        const stackCheck = canStackBlocks(node, nextNode, chainArch);
        if (!stackCheck.compatible && stackCheck.ruleCode) {
          diagnostics.push({
            code: stackCheck.ruleCode,
            severity: 'BLOCK',
            blockId: nextNode.id,
            messageZh: stackCheck.reasonZh ?? '积木纵向拼接不兼容。',
            remediationZh: '请调整积木顺序或移除跨架构积木。',
          });
        }
      }
    }

    currentId = node.nextId;
  }

  return diagnostics;
}
