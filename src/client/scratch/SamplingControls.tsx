import { sceneText } from './novice-scenes.js';
import React from 'react';
import { normalizeDanbooruTags } from '../../compiler/presets.js';
import { PromptSnippetShelf } from './PromptSnippetShelf.js';

import { RX9070XT_LOCKED_VAE_OVERLAP, RX9070XT_LOCKED_VAE_TILE_SIZE } from '../../shared/index.js';
import { PromptSlotBuilder } from './PromptSlotBuilder.js';
import { DanbooruTagEditor } from './DanbooruTagEditor.js';
import { ParamHint } from './LearningMode.js';
import { UiIcon } from './UiIcons.js';
import type { RenderControlsArgs } from './block-control-types.js';

export function renderSamplingControls({
  block,
  chainArch,
  effectiveArch,
  promptAreaRef,
  shouldFocusPrompt,
  onPromptFocused,
  onUpdateParam,
}: RenderControlsArgs): React.ReactElement | null {
  switch (block.kind) {
    case 'prompt_positive':
    case 'prompt_negative': {
      const isIllustriousMode = chainArch === 'illustrious' || block.arch === 'illustrious';
      const textVal = String(block.params.text ?? '');
      // Loaded recipes can store the subject and negative text outside the tag array.
      // Matching the compiler avoids losing that text when the first tag edit rewrites both fields.
      const storedTags = Array.isArray(block.params.tags) ? block.params.tags.map(String) : [];
      const rawTags = isIllustriousMode ? normalizeDanbooruTags(storedTags,textVal) : storedTags;

      const description = block.kind === 'prompt_positive'
        ? sceneText.get(isIllustriousMode ? rawTags.join(', ') : textVal) : undefined;
      const wizard = block.kind==='prompt_positive' && <>
        <button type="button" data-director-tab="camera" className="cs-toolbar-btn">构图导演板 · 机位罗盘</button>
        <PromptSlotBuilder arch={isIllustriousMode ? 'illustrious' : effectiveArch}
        text={isIllustriousMode ? rawTags.join(', ') : (textVal || rawTags.join(', '))}
        onApply={next=>isIllustriousMode
          ? onUpdateParam(block.id,'tags',next.split(/,\s*/).map(t=>t.trim()).filter(Boolean))
          : onUpdateParam(block.id,'text',next)}/></>;
      if (isIllustriousMode) {
        return (
          <>{wizard}{description && <p>{description}</p>}
          <details open={!description || shouldFocusPrompt}>
            <summary>编辑生图标签</summary>
            <DanbooruTagEditor negative={block.kind==='prompt_negative'}
            inputId={`cs-${block.id}-tags`}
            tags={rawTags}
            autoFocus={shouldFocusPrompt}
            onAutoFocused={onPromptFocused}
            placeholder={
              block.kind === 'prompt_positive'
                ? '输入角色/场景 Danbooru 标签，逗号自动成签…'
                : '输入负向防崩标签…'
            }
            onChange={(nextTags) => onUpdateParam(block.id, 'tags', nextTags)}
          /></details></>
        );
      }

      return (
        <div className="cs-ctrl-stack">
          {wizard}
          <textarea
            ref={promptAreaRef}
            id={`cs-${block.id}-text`}
            name={`cs-${block.id}-text`}
            aria-label={block.kind === 'prompt_positive' ? '正向提示词' : '负向提示词'}
            rows={block.kind === 'prompt_positive' ? 4 : 2}
            className="cs-well-textarea"
            placeholder={
              block.kind === 'prompt_positive'
                ? '使用电影级自然语言描述光影、镜头焦段、主体材质与氛围…'
                : 'Krea 2 Turbo (cfg=1.0) 下负向词将通过 ConditioningZeroOut 零化'
            }
            value={description ?? textVal}
            onChange={(e) => onUpdateParam(block.id, 'text', e.target.value)}
          />
          {description && <details><summary>查看英文生图词</summary>{textVal}</details>}
          {block.kind === 'prompt_negative' && <PromptSnippetShelf kind="negative" text={textVal}
            onReplace={next=>onUpdateParam(block.id,'text',next)}
            onInsert={(value,prefix)=>onUpdateParam(block.id,'text',(prefix?[value,textVal]:[textVal,value]).filter(Boolean).join(', '))}/>}
          {block.kind === 'prompt_negative' && effectiveArch === 'krea2' && (
            <div className="cs-inline-note">
              <UiIcon name="info" size={11} /> Krea 2 Turbo 锁定 cfg=1.0 时自动跳过负向引导以节省显存与算力
            </div>
          )}
        </div>
      );
    }

    case 'latent_canvas_size': {
      const width = Number(block.params.width ?? 1536);
      const height = Number(block.params.height ?? 864);
      const followTier = block.params.followHardwareTier !== false;
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span className="cs-ctrl-label-row">
              宽度 W
              <ParamHint kind={block.kind} param="width" />
            </span>
            <input
              id={`cs-${block.id}-width`}
              name={`cs-${block.id}-width`}
              type="number"
              step={64}
              min={512}
              max={2048}
              disabled={followTier}
              className="cs-well-input cs-mono"
              value={width}
              onChange={(e) => onUpdateParam(block.id, 'width', Number(e.target.value) || 1280)}
            />
          </label>
          <span className="cs-times-x">×</span>
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span>高度 H</span>
            <input
              id={`cs-${block.id}-height`}
              name={`cs-${block.id}-height`}
              type="number"
              step={64}
              min={512}
              max={2048}
              disabled={followTier}
              className="cs-well-input cs-mono"
              value={height}
              onChange={(e) => onUpdateParam(block.id, 'height', Number(e.target.value) || 720)}
            />
          </label>
          <label className="cs-well-check">
            <input
              id={`cs-${block.id}-followHardwareTier`}
              name={`cs-${block.id}-followHardwareTier`}
              type="checkbox"
              checked={followTier}
              onChange={(e) => onUpdateParam(block.id, 'followHardwareTier', e.target.checked)}
            />
            <span>锁定跟随橙色安全档位</span>
          </label>
        </div>
      );
    }

    case 'sampler_single_pass': {
      const steps = Number(block.params.steps ?? (effectiveArch === 'illustrious' ? 24 : 12));
      const cfg = Number(block.params.cfg ?? (effectiveArch === 'illustrious' ? 5.5 : 1.0));
      const cfgUnlocked = block.params.cfgExpertUnlocked === true;
      const samplerName = String(block.params.samplerName ?? 'euler');
      const scheduler = String(block.params.scheduler ?? 'simple');
      const isKrea2 = effectiveArch === 'krea2';
      const stepsRecMin = isKrea2 ? 8 : 18;
      const stepsRecMax = isKrea2 ? 16 : 32;
      const stepsOutOfRange = steps < stepsRecMin || steps > stepsRecMax;
      const cfgRecMin = isKrea2 ? 1.0 : 4.5;
      const cfgRecMax = isKrea2 ? 1.0 : 7.5;
      const cfgOutOfRange = cfg < cfgRecMin || cfg > cfgRecMax;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                步数 Steps
                <span className={`cs-range-hint ${stepsOutOfRange ? 'cs-range-hint--warn' : ''}`}>
                  推荐 {stepsRecMin}–{stepsRecMax}
                </span>
                <ParamHint kind={block.kind} param="steps" />
              </span>
              <input
                id={`cs-${block.id}-steps`}
                name={`cs-${block.id}-steps`}
                type="number"
                min={4}
                max={60}
                className={`cs-well-input cs-mono ${stepsOutOfRange ? 'cs-well-input--warn' : ''}`}
                value={steps}
                onChange={(e) => onUpdateParam(block.id, 'steps', Number(e.target.value) || 12)}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                CFG
                {isKrea2 && !cfgUnlocked && <UiIcon name="lock" size={10} />}
                <span className={`cs-range-hint ${cfgOutOfRange ? 'cs-range-hint--warn' : ''}`}>
                  {isKrea2 ? '推荐 1.0' : `推荐 ${cfgRecMin}–${cfgRecMax}`}
                </span>
                <ParamHint kind={block.kind} param="cfg" />
              </span>
              <input
                id={`cs-${block.id}-cfg`}
                name={`cs-${block.id}-cfg`}
                type="number"
                step={0.5}
                min={1}
                max={12}
                disabled={isKrea2 && !cfgUnlocked}
                className={`cs-well-input cs-mono ${cfgOutOfRange ? 'cs-well-input--warn' : ''}`}
                value={cfg}
                onChange={(e) => onUpdateParam(block.id, 'cfg', Number(e.target.value) || 1.0)}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                采样器
                <ParamHint kind={block.kind} param="samplerName" />
              </span>
              <select
                id={`cs-${block.id}-samplerName`}
                name={`cs-${block.id}-samplerName`}
                className="cs-well-select cs-mono"
                value={samplerName}
                onChange={(e) => onUpdateParam(block.id, 'samplerName', e.target.value)}
              >
                <option value="euler">euler</option>
                <option value="euler_ancestral">euler_ancestral</option>
                <option value="dpmpp_2m">dpmpp_2m</option>
                <option value="dpmpp_sde">dpmpp_sde</option>
              </select>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                调度器
                <ParamHint kind={block.kind} param="scheduler" />
              </span>
              <select
                id={`cs-${block.id}-scheduler`}
                name={`cs-${block.id}-scheduler`}
                className="cs-well-select cs-mono"
                value={scheduler}
                onChange={(e) => onUpdateParam(block.id, 'scheduler', e.target.value)}
              >
                <option value="simple">simple</option>
                <option value="karras">karras</option>
                <option value="normal">normal</option>
                <option value="beta">beta</option>
              </select>
            </label>
          </div>
          {isKrea2 && (
            <label className="cs-well-check">
              <input
                id={`cs-${block.id}-cfgExpertUnlocked`}
                name={`cs-${block.id}-cfgExpertUnlocked`}
                type="checkbox"
                checked={cfgUnlocked}
                onChange={(e) => {
                  const checked = e.target.checked;
                  onUpdateParam(block.id, 'cfgExpertUnlocked', checked);
                  if (!checked) {
                    onUpdateParam(block.id, 'cfg', 1.0);
                  }
                }}
              />
              <span>手动解锁 CFG（生成速度约减半；大面积局部重绘时仍会拦截）</span>
            </label>
          )}
        </div>
      );
    }

    case 'sampler_second_pass_expert': {
      const steps = Number(block.params.steps ?? 8);
      const denoise = Number(block.params.denoise ?? 0.42);
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span>二遍步数</span>
            <input
              id={`cs-${block.id}-steps`}
              name={`cs-${block.id}-steps`}
              type="number"
              min={2}
              max={30}
              className="cs-well-input cs-mono"
              value={steps}
              onChange={(e) => onUpdateParam(block.id, 'steps', Number(e.target.value) || 8)}
            />
          </label>
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span className="cs-ctrl-label-row">
              重绘幅度 {denoise.toFixed(2)}
              <ParamHint kind={block.kind} param="denoise" />
            </span>
            <input
              id={`cs-${block.id}-denoise`}
              name={`cs-${block.id}-denoise`}
              type="range"
              min={0.1}
              max={0.85}
              step={0.02}
              className="cs-well-range"
              value={denoise}
              onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value))}
            />
          </label>
        </div>
      );
    }

    case 'vae_unified_codec':
      return (
        <div className="cs-vae-lock-strip">
          <span className="cs-vae-metric">
            <strong>VAEDecodeTiled</strong>
          </span>
          <span className="cs-vae-metric cs-mono">tile_size = {RX9070XT_LOCKED_VAE_TILE_SIZE}</span>
          <span className="cs-vae-metric cs-mono">overlap = {RX9070XT_LOCKED_VAE_OVERLAP}</span>
          <span className="cs-vae-note">已锁定安全分块，防止解码时显卡卡死</span>
        </div>
      );

    default:
      return null;
  }
}
