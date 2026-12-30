import { BLOCK_CATALOG, type CompileDiagnostic, type ModelArch, type ScratchBlockNode } from '../shared/index.js';
import { regionBoxes } from './creative.js';
import type { ActiveWorkflowTopology, ValidateAstGuardrailsOptions } from './guardrails.js';
import { checkWan, firstLastEndKey, firstLastWeights, hasFirstLastBinding, safeFirstLastFramePath, wanSource } from './motion.js';

export function safeWeight(name: unknown, gguf = false) {
  return typeof name === 'string' && name.trim() === name && !/[:\x00-\x1f]/.test(name) &&
    name.split(/[\\/]/).every(x => x && !/^\.+$/.test(x) && x.trim() === x) &&
    (/\.safetensors$/i.test(name) || (gguf && /\.gguf$/i.test(name)));
}

// Older universal blocks persisted the SDXL catalog default even on a Krea canvas.
export function controlWeight(b: ScratchBlockNode, arch: ModelArch) {
  if (arch === 'krea2' && b.arch === 'universal' &&
      b.params.controlNetName === BLOCK_CATALOG.controlnet_guidance.defaultParams.controlNetName)
    return 'flux-krea-union-controlnet-fp8.safetensors';
  return b.params.controlNetName;
}

export function assetMismatch(name: unknown, arch: ModelArch) {
  const raw = String(name).toLowerCase();
  const detected = /krea/.test(raw) ? 'krea2' : /sdxl|illustrious/.test(raw) ? 'illustrious'
    : /(^|[\\/_.-])flux/.test(raw) ? 'flux' : null;
  return detected && arch !== 'universal' && detected !== arch;
}

export function referenceInputs(blocks: readonly ScratchBlockNode[]) {
  const inputs: { id: string; path: string; block: ScratchBlockNode }[] = [];
  for (const block of blocks) {
    if (!['reference_character_lock','video_motion_i2v','image_instruction_edit','image_load_img2img',
      'controlnet_guidance'].includes(block.kind)) continue;
    const path = String((block.kind === 'video_motion_i2v' ? block.params.sourceImagePath : block.params.imagePath) ?? '').trim();
    if (path) inputs.push({ id: block.id, path, block });
    if (block.kind === 'video_motion_i2v' && block.params.frameBinding === 'first_last' &&
        safeFirstLastFramePath(block.params.endImagePath)) {
      inputs.push({ id: firstLastEndKey(block.id), path: block.params.endImagePath, block });
    }
    const secondary = String(block.params.secondaryImagePath ?? '').trim();
    if (block.kind === 'image_instruction_edit' && secondary) {
      inputs.push({ id: block.id + ':secondary', path: secondary, block });
    }
  }
  return inputs;
}

export function creativeChecks(t: ActiveWorkflowTopology, options?: ValidateAstGuardrailsOptions) {
  const out: CompileDiagnostic[] = [];
  const missing = (id: string) => options?.installedCustomNodeIds?.includes(id) === false;
  const refs = referenceInputs(t.activeBlocks);
  if (options?.requireHostMaskMeasurement) for (const ref of refs) {
    const m = options.measuredInputImages?.[ref.id];
    if (!m?.valid || !m.frozenRelPath || m.sourcePath !== ref.path ||
        (ref.block.kind === 'video_motion_i2v' && hasFirstLastBinding(ref.block) &&
          (!safeFirstLastFramePath(m.frozenRelPath) || !/^sha256:[a-f0-9]{64}$/.test(m.fingerprint))))
      out.push({ code: 'E_INPAINT_INPUT_UNFROZEN', severity: 'BLOCK', blockId: ref.block.id,
        messageZh: m?.reasonZh ?? '输入图像缺少匹配的冻结快照。', remediationZh: '请重新导入受控参考图。' });
  }
  const count = (kind: string) => t.activeBlocks.filter(b => b.kind === kind).length;
  for (const b of t.activeBlocks) {
    const p = { ...BLOCK_CATALOG[b.kind].defaultParams, ...b.params };
    const fail = (messageZh: string, code: CompileDiagnostic['code'] = 'E_SLOT_TYPE_MISMATCH') =>
      out.push({ code, severity: 'BLOCK', blockId: b.id, messageZh, remediationZh: '请检查积木参数与底座架构。' });
    const range = (v: unknown, lo: number, hi: number) => typeof v === 'number' && v >= lo && v <= hi;
    if (['reference_character_lock','image_instruction_edit'].includes(b.kind) && !String(p.imagePath ?? '').trim())
      fail('请指定参考图文件。');
    if (b.kind === 'model_flux_loader' &&
        [p.unetName,p.vaeName].some(v => /krea|qwen|sdxl|illustrious/i.test(String(v))))
      fail('FLUX 底座不可使用其他架构的模型或 VAE。','E_ARCH_SLOT_MISMATCH');
    if (b.kind === 'model_flux_loader' && (!range(p.guidance, 0, 100) ||
        !['dev','schnell','kontext'].includes(String(p.fluxVariant)) ||
        !['default','fp8_e4m3fn','fp8_e4m3fn_fast'].includes(String(p.weightDtype)))) fail('FLUX 参数无效。');
    if (b.kind === 'reference_character_lock') {
      if (t.arch === 'illustrious' && p.engineMode === 'ipadapter_plus' && missing('comfyui_ipadapter_plus'))
        fail('请一键安装 IPAdapter Plus 扩展，或切回免插件引导。');
      if (!range(p.weight,.1,1.2) || !range(p.startAt,0,1) || !range(p.endAt,Number(p.startAt),1) ||
          !['auto','ipadapter_plus','native_latent_guide'].includes(String(p.engineMode))) fail('角色权重、引擎或起止比例无效。');
    }
    if (b.kind === 'image_instruction_edit') {
      if (t.arch === 'flux' && t.modelLoaders[0]?.params.fluxVariant !== 'kontext')
        fail('FLUX 指令改图请切换到 Kontext 版本。','E_ARCH_INSTRUCTION_EDIT_UNSUPPORTED');
      if (t.arch === 'illustrious') fail('指令改图需要 Qwen-Image-Edit 或 Flux Kontext，SDXL 请使用局部重绘遮罩或图生图。',
        'E_ARCH_INSTRUCTION_EDIT_UNSUPPORTED');
      if (t.arch === 'krea2' && !/qwen[_-]image[_-]edit/i.test(String(t.modelLoaders[0]?.params.unetName)))
        out.push({ code: 'W_QWEN_EDIT_MODEL', severity: 'WARN', blockId: b.id,
          messageZh: '当前底座并非 Qwen-Image-Edit。', remediationZh: '建议切换指令改图专用底座。' });
      if (!range(p.preserveStrength,0,1) || !String(p.instructionText ?? '').trim()) fail('请填写修改指令并检查保留强度。');
      if (count(b.kind) > 1 || t.inpaintBlocks.length || t.img2imgBlocks.length) fail('请只保留一种初始图像编辑方式。');
    }
    if (b.kind === 'regional_multi_subject' && (!regionBoxes(b).length || !range(p.overlapFeatherPx,0,4096) ||
      [1,2,3,4].some(i => !range(p['region'+i+'Strength'],0,10)))) fail('请检查分区参数，区域须为归一化矩形数组。');
    if (b.kind === 'video_motion_i2v') {
      if (count(b.kind) > 1 || !range(p.fps,1,60) || !['wan_i2v','parallax_25d'].includes(String(p.engineMode)))
        fail('请保留一个有效动效积木，帧率范围为 1 至 60。');
      const flf = hasFirstLastBinding(b);
      if (flf && (p.frameBinding !== 'first_last' || p.engineMode !== 'wan_i2v' ||
          !safeFirstLastFramePath(p.sourceImagePath) || !safeFirstLastFramePath(p.endImagePath) ||
          t.activeBlockIds.has(firstLastEndKey(b.id)) ||
          Object.entries(firstLastWeights).some(([key, value]) => p[key] !== value))) {
        fail('首尾帧必须绑定两张 input 内的 PNG、JPEG 或 WebP，且使用已验证 Wan 2.1 FLF 720p 权重组。');
      }
      if (!flf && p.videoModelName === firstLastWeights.videoModelName) {
        fail('Wan 2.1 FLF 权重只能用于独立首尾帧绑定。');
      }
      if (p.engineMode === 'wan_i2v') {
        out.push(...checkWan(t,b,options?.vramGb,options?.backend));
        if (!flf && !wanSource(t,b)) fail('请指定 Wan 起始帧或参考图，以免串联第二个采样器。');
      } else if (!range(p.frameCount,9,65) || Number(p.frameCount)%4 !== 1 || !range(p.motionAmplitude,0,.25))
        fail('视差动效须为 9 至 65 帧且符合 4k+1，幅度范围 0 至 0.25。');
    }
    if ((b.kind === 'lora_stack_item' && assetMismatch(p.loraName,t.arch)) ||
        (b.kind === 'controlnet_guidance' && assetMismatch(controlWeight(b,t.arch),t.arch)))
      fail('资产与当前底座架构不兼容。','E_ARCH_SLOT_MISMATCH');
    const weights = b.kind === 'model_flux_loader' ? ['unetName','clipName1','clipName2','vaeName']
      : b.kind === 'video_motion_i2v' && p.engineMode === 'wan_i2v' ? ['videoModelName','videoTextEncoderName','videoVaeName']
      : b.kind === 'reference_character_lock' ? ['clipVisionName', ...(p.ipadapterFile ? ['ipadapterFile'] : [])] : [];
    for (const k of weights) {
      if (!safeWeight(p[k], !/vae|vision|ipadapter/i.test(k))) fail('权重文件路径或后缀不安全：' + k);
      if (/\.gguf$/i.test(String(p[k])) && missing('comfyui_gguf')) fail('请先启用 ComfyUI-GGUF。');
    }
  }
  return out;
}
