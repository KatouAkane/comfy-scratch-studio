import { PromptSnippetShelf } from './PromptSnippetShelf.js';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DANBOORU_CATEGORY_LABELS_ZH,
  lookupDanbooruZhLabel,
  suggestDanbooruTagsForInput,
  translateZhInputToDanbooruTag,
  type DanbooruBilingualEntry,
} from '../../shared/index.js';
import { UiIcon } from './UiIcons.js';

export interface DanbooruTagEditorProps {
  readonly inputId?: string;
  readonly negative?: boolean;
  readonly tags: readonly string[];
  readonly placeholder?: string;
  readonly autoFocus?: boolean;
  readonly onAutoFocused?: () => void;
  readonly onChange: (nextTags: readonly string[]) => void;
}

const WEIGHTED_TAG_RE = /^\((.+):([0-9.]+)\)$/;
const CJK_RE = /[\u3400-\u9fff]/;
const MAX_SUGGESTIONS = 8;

/**
 * Toggles standard Danbooru emphasis weight `(tag:1.15)` <-> `tag` (DESIGN_TOKENS.md §2.1).
 */
export function toggleTagWeight(tag: string): string {
  const trimmed = tag.trim();
  const match = WEIGHTED_TAG_RE.exec(trimmed);
  if (match && match[1]) {
    return match[1].trim();
  }
  return `(${trimmed}:1.15)`;
}

export function isWeightedTag(tag: string): boolean {
  return WEIGHTED_TAG_RE.test(tag.trim());
}

/** Splits a weighted capsule into its bare English body and weight label (if any). */
export function splitWeightedTag(tag: string): { readonly body: string; readonly weight: string | null } {
  const match = WEIGHTED_TAG_RE.exec(tag.trim());
  if (match && match[1] && match[2]) return { body: match[1].trim(), weight: match[2] };
  return { body: tag.trim(), weight: null };
}

/**
 * Normalizes raw user input (English or Chinese, weighted or plain) into the English
 * Danbooru capsule that Illustrious understands. Unknown text is kept verbatim.
 */
export function resolveDraftToDanbooruTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return translateZhInputToDanbooruTag(trimmed).enTag.trim();
}

/**
 * Resolves Enter-key selection in the bilingual combobox (W3-15):
 * - Explicit user keyboard/hover navigation ALWAYS wins over exact-match auto-commit.
 * - Without explicit user navigation, an exact dictionary hit (including weighted `(马尾:1.2)`)
 *   commits the typed draft directly; otherwise the auto-preselected top suggestion is picked.
 */
export function resolveDanbooruEnterAction(params: {
  readonly draft: string;
  readonly pickedSuggestion?: DanbooruBilingualEntry;
  readonly userNavigatedSuggest: boolean;
}): { readonly kind: 'pick'; readonly entry: DanbooruBilingualEntry } | { readonly kind: 'commit'; readonly raw: string } {
  const exact = translateZhInputToDanbooruTag(params.draft.trim());
  if (params.pickedSuggestion && (params.userNavigatedSuggest || !exact.zhLabel)) {
    return { kind: 'pick', entry: params.pickedSuggestion };
  }
  return { kind: 'commit', raw: params.draft };
}

/**
 * Bilingual Danbooru capsule editor for Illustrious (SDXL) prompt blocks.
 * - Capsules show the English tag with a Chinese sub-label from the built-in dictionary
 * - Typing Chinese or English opens prefix + substring suggestions; Enter converts to English
 * - Clicking a capsule toggles emphasis weight `(tag:1.15)`; clicking × removes it
 */
export function detectDanbooruTagConflicts(tags: readonly string[]) {
  const rules = [
    [['solo'],['2girls','2boys','multiple girls','multiple boys','crowd','3girls']],
    [['short hair'],['long hair','very long hair']],
    [['day','sunlight'],['night','starry sky']],
    [['standing'],['sitting','lying']],
    [['open mouth'],['closed mouth']],
    [['smile'],['expressionless']],
    [['monochrome'],['colorful']],
  ] as const;
  const normalized = tags.map(t=>splitWeightedTag(t).body.trim().toLowerCase().replace(/_/g,' '));
  const matches = (group: readonly string[]) => tags.filter((_,i)=>group.includes(normalized[i]!));
  return rules.flatMap(([left,right])=>matches(left).flatMap(a=>matches(right).map(b=>[a,b])));
}

export function DanbooruTagEditor({
  inputId = 'cs-danbooru-tags',
  negative = false,
  tags,
  placeholder = '输入标签，中文也行（如「马尾」），回车自动转成英文…',
  autoFocus,
  onAutoFocused,
  onChange,
}: DanbooruTagEditorProps): React.ReactElement {
  const [draft, setDraft] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [userNavigatedSuggest, setUserNavigatedSuggest] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const isComposingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = `${useId().replace(/:/g, '')}-tag-suggest`;

  useEffect(() => {
    if (autoFocus && inputRef.current) {
      inputRef.current.focus();
      onAutoFocused?.();
    }
  }, [autoFocus, onAutoFocused]);

  const existingLower = useMemo(
    () => new Set(tags.map((t) => splitWeightedTag(t).body.toLowerCase())),
    [tags],
  );

  const suggestions = useMemo<readonly DanbooruBilingualEntry[]>(() => {
    const q = draft.trim();
    if (!q) return [];
    return suggestDanbooruTagsForInput(q, MAX_SUGGESTIONS + 4)
      .filter((entry) => !existingLower.has(entry.en.toLowerCase()))
      .slice(0, MAX_SUGGESTIONS);
  }, [draft, existingLower]);

  const showSuggestions = suggestOpen && suggestions.length > 0;

  const pushTags = (pieces: readonly string[], prefix = false): void => {
    const next = [...tags];
    const seen = new Set(next.map((t) => splitWeightedTag(t).body.toLowerCase()));
    for (const piece of pieces) {
      const resolved = resolveDraftToDanbooruTag(piece);
      if (!resolved) continue;
      const key = splitWeightedTag(resolved).body.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(resolved);
    }
    if (next.length !== tags.length) onChange(prefix ? [...next.slice(tags.length), ...tags] : next);
  };

  const resetDraft = (): void => {
    setDraft('');
    setActiveIndex(-1);
    setUserNavigatedSuggest(false);
    setSuggestOpen(false);
  };

  const commitDraft = (raw: string): void => {
    const pieces = raw
      .split(/[,，、\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (pieces.length > 0) pushTags(pieces);
    resetDraft();
  };

  const pickSuggestion = (entry: DanbooruBilingualEntry): void => {
    pushTags([entry.en]);
    resetDraft();
    inputRef.current?.focus();
  };

  const handleToggleWeight = (index: number): void => {
    const target = tags[index];
    if (!target) return;
    const next = [...tags];
    next[index] = toggleTagWeight(target);
    onChange(next);
  };

  const handleRemove = (index: number): void => {
    onChange(tags.filter((_, i) => i !== index));
  };

  const activeOptionId =
    showSuggestions && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <>
    <div
      className="cs-tag-editor"
      data-tag-editor="bilingual"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => inputRef.current?.focus()}
    >
      <div className="cs-tag-list">
        {tags.map((tag, idx) => {
          const { body, weight } = splitWeightedTag(tag);
          const zhLabel = lookupDanbooruZhLabel(tag);
          const isRawChinese = !zhLabel && CJK_RE.test(body);
          return (
            <span
              key={`${tag}-${idx}`}
              data-tag-chip={body}
              className={[
                'cs-tag-chip',
                weight ? 'cs-tag-chip--weighted' : '',
                isRawChinese ? 'cs-tag-chip--raw-zh' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={
                isRawChinese
                  ? '词典里还没有这个词，Illustrious 可能看不懂中文，建议换成英文标签'
                  : weight
                    ? `已加强到 ${weight} 倍，再点一下恢复正常`
                    : '点一下加强这个标签（权重 1.15）'
              }
            >
              <button
                type="button"
                className="cs-tag-chip-btn"
                aria-pressed={Boolean(weight)}
                aria-label={`${body}${zhLabel ? `（${zhLabel}）` : ''}，点击切换权重`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleWeight(idx);
                }}
              >
                <span className="cs-tag-chip-en">{body}</span>
                {zhLabel && <span className="cs-tag-chip-zh">{zhLabel}</span>}
                {weight && <span className="cs-tag-chip-weight cs-mono">×{weight}</span>}
              </button>
              <button
                type="button"
                className="cs-tag-chip-remove"
                aria-label={`移除标签 ${body}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(idx);
                }}
              >
                <UiIcon name="close" size={9} />
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          id={inputId}
          name={inputId}
          type="text"
          role="combobox"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={showSuggestions}
          aria-controls={listboxId}
          {...(activeOptionId ? { 'aria-activedescendant': activeOptionId } : {})}
          className="cs-tag-input"
          value={draft}
          placeholder={tags.length === 0 ? placeholder : '+ 加标签（中英都行）'}
          onFocus={() => {
            setUserNavigatedSuggest(false);
            setSuggestOpen(true);
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onChange={(e) => {
            const val = e.target.value;
            if (!isComposingRef.current && /[,，、]/.test(val)) {
              commitDraft(val);
            } else {
              setDraft(val);
              // Chinese drafts preselect the top hit (Illustrious can't read raw Chinese);
              // Latin drafts keep custom tags unless the user arrows into the list.
              setActiveIndex(val.trim() && CJK_RE.test(val) ? 0 : -1);
              setUserNavigatedSuggest(false);
              setSuggestOpen(true);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) return;
            if (e.key === 'ArrowDown' && suggestions.length > 0) {
              e.preventDefault();
              setSuggestOpen(true);
              setUserNavigatedSuggest(true);
              setActiveIndex((i) => (i + 1) % suggestions.length);
            } else if (e.key === 'ArrowUp' && suggestions.length > 0) {
              e.preventDefault();
              setSuggestOpen(true);
              setUserNavigatedSuggest(true);
              setActiveIndex((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              const picked = showSuggestions && activeIndex >= 0 ? suggestions[activeIndex] : undefined;
              const action = resolveDanbooruEnterAction({
                draft,
                ...(picked ? { pickedSuggestion: picked } : {}),
                userNavigatedSuggest,
              });
              if (action.kind === 'pick') {
                pickSuggestion(action.entry);
              } else {
                commitDraft(action.raw);
              }
            } else if (e.key === 'Escape' && showSuggestions) {
              e.preventDefault();
              e.stopPropagation();
              setUserNavigatedSuggest(false);
              setSuggestOpen(false);
            } else if (e.key === 'Backspace' && draft === '' && tags.length > 0) {
              handleRemove(tags.length - 1);
            }
          }}
          onBlur={() => {
            if (draft.trim()) {
              commitDraft(draft);
            } else {
              setSuggestOpen(false);
            }
          }}
        />
      </div>
      {showSuggestions && (
        <ul className="cs-tag-suggest" id={listboxId} role="listbox" aria-label="中英标签联想">
          {suggestions.map((entry, idx) => (
            <li
              key={entry.en}
              id={`${listboxId}-opt-${idx}`}
              role="option"
              aria-selected={idx === activeIndex}
              data-tag-suggest={entry.en}
              className={`cs-tag-suggest-item ${idx === activeIndex ? 'cs-tag-suggest-item--active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pickSuggestion(entry);
              }}
              onMouseEnter={() => {
                setActiveIndex(idx);
                setUserNavigatedSuggest(true);
              }}
            >
              <span className="cs-tag-suggest-zh">{entry.zh}</span>
              <span className="cs-tag-suggest-en cs-mono">{entry.en}</span>
              <span className="cs-tag-suggest-cat">{DANBOORU_CATEGORY_LABELS_ZH[entry.category]}</span>
            </li>
          ))}
        </ul>
      )}
      {detectDanbooruTagConflicts(tags).map(pair=><div key={pair.join('/')} className="cs-w4" data-tag-conflict-bar="true">
        标签可能冲突，可移除其一
        {pair.map(tag=><button type="button" key={tag} onClick={()=>handleRemove(tags.indexOf(tag))}>移除 {tag}</button>)}
      </div>)}
      <div className="cs-tag-hint">
        中文直接打也行，回车自动换成英文标签 · 点胶囊加强权重 · ↑↓ 选联想词
      </div>
    </div>
    <PromptSnippetShelf kind={negative ? 'negative' : 'tags'} text={tags.join(', ')}
      onInsert={(value, prefix)=>pushTags(value.split(/[,，、\n]+/), prefix)}
      onReplace={value=>onChange(value.split(/,\s*/).filter(Boolean))}/>
    </>
  );
}
