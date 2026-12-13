import {
  normalizeDanbooruBareTagKey,
  inferWorkspaceChainArch,
  type LoraCandidateCard,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import { getActiveChainIds, updateBlockParam } from './workspace-ops.js';
import type { InpaintRefineIntent } from './studio-types.js';

export const REFINE_INTENT_HINTS: Readonly<
  Record<Exclude<InpaintRefineIntent, 'free'>, {
    readonly labelZh: string;
    readonly tags: readonly string[];
    readonly negativeTags: readonly string[];
    readonly narrative: string;
  }>
> = {
  hands: {
    labelZh: '修手',
    tags: ['five fingers', 'natural hands'],
    negativeTags: ['bad hands', 'extra digits', 'fused fingers', 'missing fingers'],
    narrative: 'natural relaxed hands with five well-formed fingers',
  },
  face: {
    labelZh: '改表情',
    tags: ['detailed face', 'beautiful detailed eyes'],
    negativeTags: ['poorly drawn face', 'bad eyes'],
    narrative: 'a clear natural facial expression with detailed eyes',
  },
};

export function pickDownloadState(card: LoraCandidateCard): Partial<LoraCandidateCard> {
  return {
    ...(card.downloadState ? { downloadState: card.downloadState } : {}),
    ...(card.installedRelPath ? { installedRelPath: card.installedRelPath } : {}),
    ...(card.installedBlockId ? { installedBlockId: card.installedBlockId } : {}),
  };
}

export function appendUniqueTags(base: readonly string[], extra: readonly string[]): string[] {
  const next = [...base];
  const seen = new Set(base.map((t) => normalizeDanbooruBareTagKey(t)));
  for (const tag of extra) {
    const key = normalizeDanbooruBareTagKey(tag);
    if (key && !seen.has(key)) {
      seen.add(key);
      next.push(tag);
    }
  }
  return next;
}

export function readPromptTags(node: ScratchBlockNode): string[] {
  if (Array.isArray(node.params.tags)) return node.params.tags.map((t) => String(t)).filter(Boolean);
  return String(node.params.text ?? '')
    .split(/[,，\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Appends intent-specific fix hints (修手 / 改表情) to the active positive/negative prompt blocks:
 * Danbooru tags for Illustrious, a natural-language clause for Krea 2. Pure AST transform.
 */
export function applyInpaintRefineIntentHints(
  ast: ScratchWorkspaceAst,
  intent: InpaintRefineIntent,
): ScratchWorkspaceAst {
  if (intent === 'free') return ast;
  const hint = REFINE_INTENT_HINTS[intent];
  const arch = inferWorkspaceChainArch(ast);
  let next = ast;
  for (const id of getActiveChainIds(ast)) {
    const node = next.blocks[id];
    if (!node || node.disabled) continue;
    if (node.kind === 'prompt_positive') {
      if (arch === 'illustrious') {
        next = updateBlockParam(next, id, 'tags', appendUniqueTags(readPromptTags(node), hint.tags));
      } else {
        const text = String(node.params.text ?? '').trim();
        if (!text.toLowerCase().includes(hint.narrative)) {
          next = updateBlockParam(next, id, 'text', text ? `${text.replace(/[.。,，\s]+$/, '')}, ${hint.narrative}` : hint.narrative);
        }
      }
    } else if (node.kind === 'prompt_negative' && arch === 'illustrious') {
      next = updateBlockParam(next, id, 'tags', appendUniqueTags(readPromptTags(node), hint.negativeTags));
    }
  }
  return next;
}
