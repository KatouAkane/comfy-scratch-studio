import React, { useEffect, useRef, useState } from 'react';

export interface DanbooruTagEditorProps {
  readonly inputId?: string;
  readonly tags: readonly string[];
  readonly placeholder?: string;
  readonly autoFocus?: boolean;
  readonly onAutoFocused?: () => void;
  readonly onChange: (nextTags: readonly string[]) => void;
}

const WEIGHTED_TAG_RE = /^\((.+):([0-9.]+)\)$/;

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

/**
 * Interactive Danbooru tag capsule editor for Illustrious (SDXL) prompt blocks.
 * - Typing `,` or `Enter` creates tag capsules
 * - Clicking a capsule toggles emphasis weight `(tag:1.15)`
 * - Clicking `×` removes the capsule
 */
export function DanbooruTagEditor({
  inputId = 'cs-danbooru-tags',
  tags,
  placeholder = '输入 Danbooru 标签后按逗号或回车…',
  autoFocus,
  onAutoFocused,
  onChange,
}: DanbooruTagEditorProps): React.ReactElement {
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (autoFocus && inputRef.current) {
      inputRef.current.focus();
      onAutoFocused?.();
    }
  }, [autoFocus, onAutoFocused]);

  const commitDraft = (raw: string): void => {
    const pieces = raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (pieces.length === 0) return;

    const next = [...tags];
    const seen = new Set(next.map((t) => t.toLowerCase()));
    for (const piece of pieces) {
      if (!seen.has(piece.toLowerCase())) {
        seen.add(piece.toLowerCase());
        next.push(piece);
      }
    }
    onChange(next);
    setDraft('');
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

  return (
    <div
      className="cs-tag-editor"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => inputRef.current?.focus()}
    >
      <div className="cs-tag-list">
        {tags.map((tag, idx) => {
          const weighted = isWeightedTag(tag);
          return (
            <span
              key={`${tag}-${idx}`}
              className={`cs-tag-chip ${weighted ? 'cs-tag-chip--weighted' : ''}`}
              title="点击切换权重 (tag:1.15)"
            >
              <button
                type="button"
                className="cs-tag-chip-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleWeight(idx);
                }}
              >
                {tag}
              </button>
              <button
                type="button"
                className="cs-tag-chip-remove"
                aria-label={`移除标签 ${tag}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(idx);
                }}
              >
                ×
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          id={inputId}
          name={inputId}
          type="text"
          className="cs-tag-input"
          value={draft}
          placeholder={tags.length === 0 ? placeholder : '+ 添加标签 (逗号成签)'}
          onChange={(e) => {
            const val = e.target.value;
            if (val.includes(',') || val.includes('，')) {
              commitDraft(val);
            } else {
              setDraft(val);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitDraft(draft);
            } else if (e.key === 'Backspace' && draft === '' && tags.length > 0) {
              handleRemove(tags.length - 1);
            }
          }}
          onBlur={() => {
            if (draft.trim()) {
              commitDraft(draft);
            }
          }}
        />
      </div>
      <div className="cs-tag-hint">提示：点击任意胶囊一键切换权重 (tag:1.15)，逗号自动成签</div>
    </div>
  );
}
