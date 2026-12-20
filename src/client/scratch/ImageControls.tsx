import React from 'react';

import { formatFriendlyModelLabel } from '../store/index.js';
import { UiIcon } from './UiIcons.js';
import type { RenderControlsArgs } from './block-control-types.js';

function readLocalFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const stripped = result.replace(/^data:[^;]+;base64,/i, '').trim();
      resolve(stripped);
    };
    reader.onerror = () => reject(new Error('读取本地图片失败'));
    reader.readAsDataURL(file);
  });
}

export function renderImageControls({
  block,
  chainArch,
  effectiveArch,
  currentTier,
  onUpdateParam,
  localModels,
  installedCustomNodes,
  onOpenEnvModelsDrawer,
  onOpenCustomNodesDrawer,
  onUploadReferenceImage,
  onOpenInpaintMaskModal,
  resolveUrl,
}: RenderControlsArgs): React.ReactElement | null {
  switch (block.kind) {
    case 'image_load_inpaint_mask': {
      const maskKnown = block.params.maskAreaKnown === true;
      const ratio = Number(block.params.maskAreaRatio ?? 0);
      const pct = Math.round(ratio * 100);
      const maskPath = String(block.params.maskPath ?? '');
      const imagePath = String(block.params.imagePath ?? '');
      const fingerprint = String(block.params.maskFingerprint ?? '');
      const sourceForPaint = (imagePath || maskPath).trim();
      const hasSafeExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(sourceForPaint);
      const sourceViewUrl = hasSafeExt
        ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(sourceForPaint)}`)
        : null;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>参考图 (ComfyUI-Shared/input)</span>
              <input
                id={`cs-${block.id}-imagePath`}
                name={`cs-${block.id}-imagePath`}
                type="text"
                className="cs-well-input"
                placeholder="subject_ref.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'maskAreaKnown', false);
                  onUpdateParam(block.id, 'maskFingerprint', '');
                }}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>遮罩 PNG (Alpha)</span>
              <input
                id={`cs-${block.id}-maskPath`}
                name={`cs-${block.id}-maskPath`}
                type="text"
                className="cs-well-input"
                placeholder="subject_mask.png"
                value={maskPath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'maskPath', e.target.value);
                  onUpdateParam(block.id, 'maskAreaKnown', false);
                  onUpdateParam(block.id, 'maskFingerprint', '');
                }}
              />
            </label>
          </div>
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            {onOpenInpaintMaskModal && (
              <button
                type="button"
                className="cs-well-btn cs-well-btn--paint"
                data-action="open-inpaint-modal"
                onClick={() =>
                  onOpenInpaintMaskModal(
                    block.id,
                    sourceViewUrl,
                    sourceForPaint || 'inpaint_mask.png',
                  )
                }
              >
                <UiIcon name="brush" size={13} />
                <span>手绘涂抹重绘区域</span>
              </button>
            )}
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传参考图 / 遮罩</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>
          <div
            className="cs-inline-note"
            title={fingerprint ? `遮罩校验指纹：${fingerprint}` : undefined}
          >
            {maskKnown
              ? ratio >= 0.25
                ? `大范围遮罩 (${pct}%) · Krea 2 下将锁定 CFG = 1.0 保障不爆显存`
                : `小范围遮罩 (${pct}%) · 可安全局部重绘`
              : '点击「手绘涂抹重绘区域」或提交生成时自动校验遮罩面积与安全参数'}
          </div>
        </div>
      );
    }

    case 'image_load_img2img': {
      const imagePath = String(block.params.imagePath ?? '');
      const imageFrozenPath = String(block.params.imageFrozenPath ?? '').trim();
      const denoise = Number(block.params.denoise ?? 0.62);
      const scaleToTierCanvas = block.params.scaleToTierCanvas !== false;
      const hasSafeImageExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(imagePath.trim());
      const previewUrl =
        imageFrozenPath && hasSafeImageExt
          ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(imagePath.trim())}`)
          : null;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>参考底图</span>
              <input
                id={`cs-${block.id}-img2img-path`}
                name={`cs-${block.id}-img2img-path`}
                type="text"
                className="cs-well-input cs-mono"
                placeholder="上传或填入参考图，如 sketch_ref.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'imageFrozenPath', '');
                }}
              />
            </label>
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传参考图</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>

          {imagePath.trim() && (
            <div className="cs-ref-preview-strip">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Img2Img 参考底图缩略图"
                  className="cs-ref-preview-thumb"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
              <span className="cs-ref-preview-meta cs-mono">
                {imageFrozenPath
                  ? `✓ 底图已就绪：${imagePath}`
                  : `待导入：${imagePath}（请点右侧「上传参考图」）`}
              </span>
            </div>
          )}

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>重绘幅度 ({denoise.toFixed(2)})</span>
              <input
                id={`cs-${block.id}-img2img-denoise`}
                type="range"
                min={0.1}
                max={1.0}
                step={0.02}
                value={denoise}
                onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value))}
              />
            </label>
            <div className="cs-tier-inline-group">
              {[
                { val: 0.32, label: '0.32 微调' },
                { val: 0.62, label: '0.62 改画风' },
                { val: 0.82, label: '0.82 重塑' },
              ].map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  className={`cs-well-btn ${Math.abs(denoise - preset.val) < 0.03 ? 'cs-well-btn--active' : ''}`}
                  onClick={() => onUpdateParam(block.id, 'denoise', preset.val)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <label className="cs-well-check">
            <input
              type="checkbox"
              checked={scaleToTierCanvas}
              onChange={(e) => onUpdateParam(block.id, 'scaleToTierCanvas', e.target.checked)}
            />
            <span>自动对齐当前档位安全画幅（防超分溢出显存）</span>
          </label>
        </div>
      );
    }

    case 'controlnet_guidance': {
      const imagePath = String(block.params.imagePath ?? '');
      const imageFrozenPath = String(block.params.imageFrozenPath ?? '').trim();
      const preprocessor = String(block.params.preprocessor ?? 'canny_native');
      const controlNetName = String(
        block.params.controlNetName ??
          (chainArch === 'flux' ? 'flux1-controlnet-union-pro-2.0.safetensors' : chainArch === 'krea2'
            ? 'flux-krea-union-controlnet-fp8.safetensors'
            : 'controlnet-union-sdxl-promax.safetensors'),
      );
      const strength = Number(block.params.strength ?? 0.85);
      const endPercent = Number(block.params.endPercent ?? 0.85);
      const cnSuggestions = [
        ...new Set([
          ...(localModels?.controlnetModels ?? []),
          'controlnet-union-sdxl-promax.safetensors',
          'flux-krea-union-controlnet-fp8.safetensors',
          'flux1-controlnet-union-pro-2.0.safetensors',
        ]),
      ];
      const auxEnabled = installedCustomNodes?.some(
        (n) => n.nodeId === 'comfyui_controlnet_aux' && n.state === 'installed_enabled',
      );
      const needsAux =
        preprocessor === 'openpose_dw' ||
        preprocessor === 'depth_anything_v2' ||
        preprocessor === 'lineart_anime';
      const hasSafeImageExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(imagePath.trim());
      const previewUrl =
        imageFrozenPath && hasSafeImageExt
          ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(imagePath.trim())}`)
          : null;

      return (
        <div className="cs-ctrl-stack">
          <button type="button" data-director-tab="pose" className="cs-toolbar-btn">构图导演板 · OpenPose 摆姿</button>
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>控图参考图（线稿 / 姿态 / 构图）</span>
              <input
                id={`cs-${block.id}-cn-img`}
                type="text"
                className="cs-well-input cs-mono"
                placeholder="pose_or_sketch.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'imageFrozenPath', '');
                }}
              />
            </label>
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传控图</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>

          {imagePath.trim() && (
            <div className="cs-ref-preview-strip">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="ControlNet 控图缩略图"
                  className="cs-ref-preview-thumb"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
              <span className="cs-ref-preview-meta cs-mono">
                {imageFrozenPath
                  ? `✓ 控制源已就绪：${imagePath}`
                  : `待导入：${imagePath}（请点右侧「上传控图」）`}
              </span>
            </div>
          )}

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>特征提取方式</span>
              <select
                id={`cs-${block.id}-cn-prep`}
                className="cs-well-select"
                value={preprocessor}
                onChange={(e) => onUpdateParam(block.id, 'preprocessor', e.target.value)}
              >
                <option value="canny_native">Canny 边缘线稿（内置免装插件）</option>
                <option value="none">原图直传（已有现成骨骼图/线稿）</option>
                <option value="openpose_dw">
                  DW 全身+手部姿态 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
                <option value="depth_anything_v2">
                  Depth V2 空间景深 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
                <option value="lineart_anime">
                  动漫精细线稿 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
              </select>
            </label>
            {needsAux && !auxEnabled && onOpenCustomNodesDrawer && (
              <button
                type="button"
                className="cs-well-btn cs-well-btn--active"
                onClick={() => onOpenCustomNodesDrawer()}
              >
                <UiIcon name="puzzle" size={13} />
                <span>安装 controlnet_aux</span>
              </button>
            )}
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>控图权重模型</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(controlNetName)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-cn-model`}
                type="text"
                list={`cs-cn-models-${block.id}`}
                className="cs-well-input cs-mono"
                value={controlNetName}
                onChange={(e) => onUpdateParam(block.id, 'controlNetName', e.target.value)}
              />
              <datalist id={`cs-cn-models-${block.id}`}>
                {cnSuggestions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-well-btn"
                onClick={() => onOpenEnvModelsDrawer('controlnet_models')}
              >
                <UiIcon name="download" size={13} />
                <span>下载权重</span>
              </button>
            )}
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>控图强度 ({strength.toFixed(2)})</span>
              <input
                type="range"
                min={0.1}
                max={1.5}
                step={0.05}
                value={strength}
                onChange={(e) => onUpdateParam(block.id, 'strength', Number(e.target.value))}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>介入步长 ({Math.round(endPercent * 100)}%)</span>
              <input
                type="range"
                min={0.25}
                max={1.0}
                step={0.05}
                value={endPercent}
                onChange={(e) => onUpdateParam(block.id, 'endPercent', Number(e.target.value))}
              />
            </label>
          </div>
        </div>
      );
    }

    case 'detailer_face_refine': {
      const engineMode = String(block.params.engineMode ?? 'zero_sampler_enhance');
      const focusPreset = String(block.params.focusPreset ?? 'portrait_upper_center');
      const featherPx = Number(block.params.featherPx ?? 24);
      const denoise = Number(block.params.denoise ?? 0.35);
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>精修方式</span>
              <select
                id={`cs-${block.id}-detailer-mode`}
                className="cs-well-select"
                value={engineMode}
                onChange={(e) => onUpdateParam(block.id, 'engineMode', e.target.value)}
              >
                <option value="zero_sampler_enhance">快速高清锐化（推荐 · 稳速不卡顿）</option>
                <option value="native_crop_512">局部重绘精修（仅 1080p 高档）</option>
                <option value="impact_pack_yolo">多人脸检测重绘（高档 · 需扩展）</option>
              </select>
            </label>
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>焦点区域</span>
              <select
                id={`cs-${block.id}-detailer-focus`}
                className="cs-well-select"
                value={focusPreset}
                onChange={(e) => onUpdateParam(block.id, 'focusPreset', e.target.value)}
              >
                <option value="portrait_upper_center">人像面部 / 上半身居中</option>
                <option value="center_square">画面正中央主体</option>
                <option value="custom_box">自定义比例区域</option>
              </select>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>边缘羽化 ({featherPx}px)</span>
              <input
                type="number"
                min={4}
                max={96}
                className="cs-well-input cs-mono"
                value={featherPx}
                onChange={(e) => onUpdateParam(block.id, 'featherPx', Number(e.target.value) || 24)}
              />
            </label>
            {engineMode !== 'zero_sampler_enhance' && (
              <label className="cs-ctrl-label cs-ctrl-label--compact">
                <span>重绘幅度 ({denoise.toFixed(2)})</span>
                <input
                  type="number"
                  min={0.15}
                  max={0.65}
                  step={0.05}
                  className="cs-well-input cs-mono"
                  value={denoise}
                  onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value) || 0.35)}
                />
              </label>
            )}
          </div>

          <div className="cs-inline-note">
            {engineMode === 'zero_sampler_enhance'
              ? '✓ 焦点区域 4x 超分后自然羽化融合，保底档与中档均可流畅直出'
              : currentTier === 'high_1080p'
                ? '已启用分块安全解码，局部重绘耗时较长，建议空闲时运行'
                : '当前档位不支持二遍重绘，请切换为「快速高清锐化」或切至高档 1080p'}
          </div>
        </div>
      );
    }

    case 'image_pixel_upscale': {
      const rawMode = String(block.params.mode ?? 'scale_by');
      const mode = rawMode === 'esrgan_model' ? 'upscale_model' : rawMode;
      const scaleBy = Number(block.params.scaleBy ?? 1.5);
      const upscaleModelName = String(
        block.params.upscaleModelName ??
          (effectiveArch === 'illustrious' ? '4x-AnimeSharp.safetensors' : '4x-UltraSharp.safetensors'),
      );
      const upscaleSuggestions = [
        ...new Set([
          ...(localModels?.upscaleModels ?? []),
          '4x-UltraSharp.safetensors',
          '4x-AnimeSharp.safetensors',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>放大方式</span>
              <select
                id={`cs-${block.id}-mode`}
                name={`cs-${block.id}-mode`}
                className="cs-well-select"
                value={mode}
                onChange={(e) => onUpdateParam(block.id, 'mode', e.target.value)}
              >
                <option value="scale_by">纯像素插值 (ImageScaleBy)</option>
                <option value="upscale_model">纯超分模型 (ESRGAN / UltraSharp)</option>
              </select>
            </label>
            {mode === 'scale_by' && (
              <label className="cs-ctrl-label cs-ctrl-label--compact">
                <span>倍率</span>
                <select
                  id={`cs-${block.id}-scaleBy`}
                  name={`cs-${block.id}-scaleBy`}
                  className="cs-well-select cs-mono"
                  value={String(scaleBy)}
                  onChange={(e) => onUpdateParam(block.id, 'scaleBy', Number(e.target.value))}
                >
                  <option value="1.25">1.25x</option>
                  <option value="1.5">1.5x</option>
                  <option value="2">2.0x</option>
                </select>
              </label>
            )}
          </div>
          {mode === 'upscale_model' && (
            <label className="cs-ctrl-label cs-ctrl-label--full">
              <span>超分模型 (.safetensors)</span>
              <input
                id={`cs-${block.id}-upscaleModelName`}
                name={`cs-${block.id}-upscaleModelName`}
                type="text"
                list={`cs-upscale-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={upscaleModelName}
                onChange={(e) => onUpdateParam(block.id, 'upscaleModelName', e.target.value)}
              />
              <datalist id={`cs-upscale-list-${block.id}`}>
                {upscaleSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
          )}
        </div>
      );
    }

    case 'image_output_stage': {
      const prefix = String(block.params.filenamePrefix ?? 'ComfyScratch');
      const autoPurge = block.params.autoPurgeAfterSave !== false;
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--grow">
            <span>输出文件前缀 (ComfyUI-Shared/output)</span>
            <input
              id={`cs-${block.id}-filenamePrefix`}
              name={`cs-${block.id}-filenamePrefix`}
              type="text"
              className="cs-well-input cs-mono"
              value={prefix}
              onChange={(e) => onUpdateParam(block.id, 'filenamePrefix', e.target.value)}
            />
          </label>
          <label className="cs-well-check">
            <input
              id={`cs-${block.id}-autoPurgeAfterSave`}
              name={`cs-${block.id}-autoPurgeAfterSave`}
              type="checkbox"
              checked={autoPurge}
              onChange={(e) => onUpdateParam(block.id, 'autoPurgeAfterSave', e.target.checked)}
            />
            <span>完成后自动释放显存</span>
          </label>
          {([['guidedCleanBackdrop','引导净底'], ['exportCleanCutout','同步透明抠图'],
            ['exportMangaScreentone','同步黑白网点']] as const).map(([key,label]) =>
            <label className="cs-well-check" key={key}>
              <input type="checkbox" checked={block.params[key] === true}
                onChange={e => onUpdateParam(block.id,key,e.target.checked)}/>{label}
            </label>)}
          {block.params.exportMangaScreentone === true && <label className="cs-well-check cs-mono">
            网线 {Number(block.params.screentoneLpi ?? 45)} LPI
            <input type="range" min={25} max={90} value={Number(block.params.screentoneLpi ?? 45)}
              onChange={e=>onUpdateParam(block.id,'screentoneLpi',e.target.valueAsNumber)}/>
          </label>}
        </div>
      );
    }
    default:
      return null;
  }
}
