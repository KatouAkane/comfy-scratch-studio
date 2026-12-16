import type { WorkflowReviewEdge, WorkflowReviewSourceNode } from '../../shared/workflow-review-types.js';
import { asRecord } from './graph-format.js';

export const REVIEW_MAX_NODES = 256;
export const REVIEW_MAX_LINKS = 768;
export const REVIEW_MAX_NODE_FIELDS = 48;
export const REVIEW_MAX_SLOT = 63;
export const REVIEW_MAX_NUMBER = 1_000_000;

const UI_ONLY = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode']);

type CapturedSourceNode = Omit<WorkflowReviewSourceNode, 'activeNode'> & { rawKey: string };

export interface CapturedLiteGraphReview {
  readonly exceedsBudget: boolean;
  readonly nodes: readonly CapturedSourceNode[];
  readonly edges: readonly WorkflowReviewEdge[];
  readonly omittedSourceNodes: number;
  readonly omittedSourceLinks: number;
  readonly omittedScalarValues: number;
}

export function reviewScalar(value: unknown): value is number | boolean {
  return typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= REVIEW_MAX_NUMBER);
}

export function reviewSlot(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= REVIEW_MAX_SLOT;
}

export function reviewNodeKey(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(value) ? value : null;
}

function safeSourceId(key: string): number | undefined {
  return /^(?:0|[1-9][0-9]{0,8})$/.test(key) ? Number(key) : undefined;
}

function nodeMode(node: Record<string, unknown>): WorkflowReviewSourceNode['mode'] {
  if (node.mode === 2 || node.mode === '2') return 'muted';
  if (node.mode === 4 || node.mode === '4') return 'bypassed';
  if (typeof node.type === 'string' && UI_ONLY.has(node.type.trim())) return 'ui_only';
  return 'active';
}

function sourceLink(entry: unknown): [unknown, unknown, unknown, unknown] | null {
  if (Array.isArray(entry) && entry.length >= 5) return [entry[1], entry[2], entry[3], entry[4]];
  const raw = asRecord(entry);
  return raw ? [raw.origin_id, raw.origin_slot, raw.target_id, raw.target_slot] : null;
}

/** Capture topology and safe positional widgets before legacy LiteGraph normalization drops them. */
export function captureLiteGraphReview(root: Record<string, unknown>): CapturedLiteGraphReview {
  const nodes = Array.isArray(root.nodes) ? root.nodes : [];
  const links = Array.isArray(root.links) ? root.links : [];
  if (nodes.length > REVIEW_MAX_NODES || links.length > REVIEW_MAX_LINKS) {
    return {
      exceedsBudget: true, nodes: [], edges: [],
      omittedSourceNodes: Math.min(nodes.length, REVIEW_MAX_NODES + 1),
      omittedSourceLinks: Math.min(links.length, REVIEW_MAX_LINKS + 1), omittedScalarValues: 0,
    };
  }

  let omittedSourceNodes = 0;
  let omittedSourceLinks = 0;
  let omittedScalarValues = 0;
  const byKey = new Map<string, Omit<CapturedSourceNode, 'id'>>();
  const ambiguousKeys = new Set<string>();
  for (const item of nodes) {
    const n = asRecord(item);
    const key = reviewNodeKey(n?.id);
    if (!n || key === null || ambiguousKeys.has(key)) {
      omittedSourceNodes++;
      continue;
    }
    if (byKey.delete(key)) {
      ambiguousKeys.add(key);
      omittedSourceNodes += 2;
      continue;
    }
    const rawWidgets = Array.isArray(n.widgets_values) ? n.widgets_values : [];
    const widgets: { position: number; value: number | boolean }[] = [];
    for (let i = 0; i < Math.min(REVIEW_MAX_NODE_FIELDS, rawWidgets.length); i++) {
      const value = rawWidgets[i];
      if (widgets.length < 2 && reviewScalar(value)) widgets.push({ position: i, value });
    }
    omittedScalarValues += Math.min(rawWidgets.length, REVIEW_MAX_NODE_FIELDS + 1) - widgets.length;
    const sourceId = safeSourceId(key);
    byKey.set(key, { rawKey: key, mode: nodeMode(n), widgets, ...(sourceId === undefined ? {} : { sourceId }) });
  }
  const keys = [...byKey.keys()].sort();
  const sourceOrdinal = new Map(keys.map((key, i) => [key, i]));
  const edges: WorkflowReviewEdge[] = [];
  for (const raw of links) {
    const link = sourceLink(raw);
    const fromKey = reviewNodeKey(link?.[0]);
    const toKey = reviewNodeKey(link?.[2]);
    const outputSlot = link?.[1];
    const inputSlot = link?.[3];
    const from = fromKey === null ? undefined : sourceOrdinal.get(fromKey);
    const to = toKey === null ? undefined : sourceOrdinal.get(toKey);
    if (from === undefined || to === undefined || !reviewSlot(outputSlot) || !reviewSlot(inputSlot)) {
      omittedSourceLinks++;
      continue;
    }
    edges.push({ from, to, outputSlot, inputSlot });
  }
  edges.sort((a, b) => a.from - b.from || a.to - b.to || a.outputSlot - b.outputSlot || a.inputSlot - b.inputSlot);
  return {
    exceedsBudget: false, nodes: keys.map((key, id) => ({ ...byKey.get(key)!, id })), edges,
    omittedSourceNodes, omittedSourceLinks, omittedScalarValues,
  };
}
