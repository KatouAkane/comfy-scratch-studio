export const PROMPT_SNIPPET_KINDS = ['tags', 'style', 'negative', 'natural'] as const;

export type PromptSnippetKind = typeof PROMPT_SNIPPET_KINDS[number];
export interface PromptSnippet {
  readonly id: string;
  readonly labelZh: string;
  readonly english: string;
  readonly chinese: string;
  readonly kind: PromptSnippetKind;
}

export interface PromptConflictToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface PromptConflict {
  readonly group: 'view' | 'light' | 'style';
  readonly labelZh: string;
  readonly tokens: readonly PromptConflictToken[];
}

const AXES = [
  { group: 'view', labelZh: '可能同时使用了相反视角', alternatives: [
    ['front view', 'view from front', '正视图', '正面视角'],
    ['back view', 'rear view', 'view from behind', '背视图', '背面视角'],
    ['from above', 'high angle', 'bird’s eye view', "bird's eye view", '俯视', '俯拍'],
    ['from below', 'low angle', "worm's eye view", '仰视', '仰拍'],
  ] },
  { group: 'light', labelZh: '可能同时使用了不同的照明设定', alternatives: [
    ['hard light', 'harsh lighting', '硬光', '硬照明'],
    ['soft light', 'soft lighting', 'diffused lighting', '柔光', '漫射照明'],
  ] },
  { group: 'style', labelZh: '可能同时使用了不同的画风设定', alternatives: [
    ['photorealistic', 'photorealism', 'photo realistic', '照片写实', '照片级写实'],
    ['flat vector', 'flat vector art', 'flat vector illustration', '扁平矢量', '扁平矢量插画'],
  ] },
] as const;

const DELIMITER = /[,，;；、\n]/u;

function tokenize(text: string, truncated = false): PromptConflictToken[] {
  const tokens: PromptConflictToken[] = [];
  let start = 0;
  const closers: string[] = [];
  const brackets: Record<string, string> = { '(': ')', '[': ']', '{': '}', '（': '）' };
  for (let i = 0; i <= text.length; i++) {
    // An unfinished final tag cannot safely be highlighted or removed.
    if (truncated && i === text.length) break;
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (i === text.length || (!closers.length && c !== undefined && DELIMITER.test(c))) {
      const raw = text.slice(start, i);
      const token = raw.trim();
      if (token) {
        const left = start + raw.length - raw.trimStart().length;
        tokens.push({ text: token, start: left, end: left + token.length });
      }
      start = i + 1;
      continue;
    }
    if (c === closers.at(-1)) { closers.pop(); continue; }
    if (c !== undefined && Object.hasOwn(brackets, c)) closers.push(brackets[c]!);
    else if ((c === '"' || c === '“') && text.slice(start, i).trim() === '') {
      closers.push(c === '“' ? '”' : '"');
    }
  }
  return tokens;
}

function normalizeTag(value: string): string {
  let tag = value.normalize('NFKC').trim().toLowerCase().replaceAll('_', ' ');
  while (/^[(\[].*[)\]]$/su.test(tag)) {
    tag = tag.slice(1, -1).replace(/:\s*[-+]?(?:\d+(?:\.\d+)?|\.\d+)\s*$/u, '').trim();
  }
  return tag.replace(/\s+/gu, ' ');
}

/** Deliberately soft: exact offline labels only, never blocks or rewrites a prompt. */
export function findPromptConflicts(text: string): PromptConflict[] {
  const normalized = tokenize(text.slice(0, 32_768), text.length > 32_768).map(token => ({ token, tag: normalizeTag(token.text) }));
  const result: PromptConflict[] = [];
  for (const axis of AXES) {
    const matches = normalized.flatMap(({ token, tag }) => {
      const alternative = axis.alternatives.findIndex(aliases => (aliases as readonly string[]).includes(tag));
      return alternative < 0 ? [] : [{ token, alternative }];
    });
    // Above/below and front/back are independent axes; either opposed pair can warn.
    const pairs = axis.group === 'view' ? [[0, 1], [2, 3]] : [[0, 1]];
    for (const [left, right] of pairs) {
      if (matches.some(x => x.alternative === left) && matches.some(x => x.alternative === right)) {
        result.push({ group: axis.group, labelZh: axis.labelZh,
          tokens: matches.filter(x => x.alternative === left || x.alternative === right).map(x => x.token) });
      }
    }
  }
  return result;
}

/** Removes only the selected token if it is still a conflict in the current prompt. */
export function removePromptConflictToken(text: string, token: PromptConflictToken): string {
  const matched = findPromptConflicts(text).some(conflict => conflict.tokens.some(found =>
    found.start === token.start && found.end === token.end && found.text === token.text));
  if (!matched) return text;
  const left = text.slice(0, token.start);
  const right = text.slice(token.end);
  const following = right.match(/^\s*[,，;；、\n][^\S\n]*/u);
  if (following) return left + right.slice(following[0].length);
  return left.replace(/[,，;；、\n]\s*$/u, '').trimEnd() + right;
}
