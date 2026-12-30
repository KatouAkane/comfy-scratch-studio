import React, { useEffect, useRef, useState } from 'react';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { expandWorkspaceMacros, normalizeDanbooruTags } from '../../compiler/presets.js';
import type { ScratchWorkspaceAst } from '../../shared/index.js';
import { BLOCK_CATALOG } from '../../shared/index.js';

export function companionPrompt(workspace: ScratchWorkspaceAst) {
  const expanded = expandWorkspaceMacros(expandCustomMacroGroups(workspace).workspace);
  const topology = collectActiveWorkflowTopology(expanded);
  const motion = topology.activeBlocks.find(b => b.kind === 'video_motion_i2v' && b.params.engineMode === 'wan_i2v');
  const edit = topology.activeBlocks.find(b => b.kind === 'image_instruction_edit');
  const source = topology.singleSamplers[0]?.inputs.positive_in;
  const upstream = source ? expanded.blocks[source] : undefined;
  const routed = upstream?.kind === 'controlnet_guidance' && upstream.inputs.positive_in
    ? expanded.blocks[upstream.inputs.positive_in] : upstream;
  const positive = routed?.kind === 'prompt_positive' ? routed : topology.positivePrompts[0];
  const block = motion ?? edit ?? positive;
  if (!block) return undefined;
  const own = workspace.blocks[block.id];
  const editable = !!own && !own.disabled && own.kind === block.kind;
  const tags = !motion && !edit && topology.arch === 'illustrious';
  const key = motion ? 'motionPrompt' : edit ? 'instructionText' : tags ? 'tags' : 'text';
  const label = motion ? '动态提示词' : edit ? '编辑指令' : tags ? '正向标签' : '正向提示词';
  const text = String(block.params.text ?? '');
  const rawTags = Array.isArray(block.params.tags) ? block.params.tags.map(String) : [];
  const value = motion ? String((motion.params.motionPrompt ?? BLOCK_CATALOG.video_motion_i2v.defaultParams.motionPrompt)
      || topology.positivePrompts[0]?.params.text || '')
    : edit ? String(edit.params.instructionText ?? '')
    : tags ? normalizeDanbooruTags(rawTags, text).join(', ') : text || rawTags.join(', ');
  return { id: block.id, key, label, tags, value, editable };
}

export function CompactPrompt({ value, label, tags, editable, onEdit }: {
  label: string; editable: boolean;
  value: string; tags: boolean; onEdit: (text: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const echo = useRef(value);
  const composing = useRef(false);
  const publish = (raw: string) => {
    const normalized = tags ? normalizeDanbooruTags([], raw.replace(/、/g, ',')).join(', ') : raw;
    if (normalized === echo.current) return;
    echo.current = normalized;
    onEdit(normalized);
  };
  useEffect(() => {
    if (value !== echo.current) { echo.current = value; setDraft(value); }
  }, [value]);
  return (
    <label className="cs-compact-prompt" style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '5px 8px', flexShrink: 0 }}>
      <span style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{label}{editable ? '' : ' · 只读'}</span>
      <textarea
        rows={4}
        aria-label={'侧栏' + label}
        readOnly={!editable}
        className="cs-well-textarea"
        style={{
          minWidth: 0,
          minHeight: 84,
          flex: 1,
          resize: 'none',
          color: 'var(--cs-text-primary)',
          background: 'var(--cs-surface-elevated)',
        }}
        value={draft}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(e) => { composing.current = false; publish(e.currentTarget.value); }}
        onBlur={() => { if (!composing.current) setDraft(echo.current); }}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          setDraft(raw);
          if (!composing.current) publish(raw);
        }}
      />
    </label>
  );
}
