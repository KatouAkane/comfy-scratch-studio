import { BIG_G_VISION, NOOB_IPA, usesMark1 } from '../shared/creative-nodes.js';
import { BLOCK_CATALOG, type ScratchBlockNode, type ModelArch } from '../shared/index.js';
import { normalizeDanbooruTags } from './presets.js';
import type { ValidateAstGuardrailsOptions } from './guardrails.js';

type Link = readonly [string, number];
type Box = [number, number, number, number];

export function regionBoxes(block: ScratchBlockNode): Box[] {
  const p = block.params;
  switch (p.layoutMode) {
    case 'top_bottom': return [[0,0,1,.5], [0,.5,1,.5]];
    case 'left_center_right': return [[0,0,1/3,1], [1/3,0,1/3,1], [2/3,0,1/3,1]];
    case 'custom_boxes': {
      let raw: unknown = p.customBoxesJson;
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
      }
      if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4 || !raw.every(box =>
        Array.isArray(box) && box.length === 4 && box.every(x => Number.isFinite(x) && x >= 0 && x <= 1) &&
        box[2] > 0 && box[3] > 0 && box[0]+box[2] <= 1.000001 && box[1]+box[3] <= 1.000001)) return [];
      return raw as Box[];
    }
    default: return [[0,0,.5,1], [.5,0,.5,1]];
  }
}

export function applyCreativeBlocks(blocks: readonly ScratchBlockNode[], arch: ModelArch,
  loader: ScratchBlockNode, width: number, height: number, clip: Link, vae: Link,
  model: Link, conditioning: Link, text: string, options: ValidateAstGuardrailsOptions | undefined,
  emit: (type: string, inputs: Record<string, unknown>, owner: ScratchBlockNode) => string) {
  let owner = loader;
  const node = (type: string, inputs: Record<string, unknown>): Link => [emit(type, inputs, owner), 0];
  const load = (id: string, raw: unknown) => node('LoadImage', {
    image: options?.measuredInputImages?.[id]?.frozenRelPath ?? String(raw).trim(),
  });
  const latent = (image: Link) => node('VAEEncode', { vae, pixels: node('ImageScale', {
    image, upscale_method: 'lanczos', width, height, crop: 'center',
  }) });
  let initial: Link | undefined;
  let denoise: number | undefined;
  const edit = blocks.find(b => b.kind === 'image_instruction_edit');
  if (edit) {
    owner = edit;
    const p = edit.params;
    const image = load(edit.id, p.imagePath);
    const second = String(p.secondaryImagePath ?? '').trim()
      ? load(edit.id + ':secondary', p.secondaryImagePath) : undefined;
    initial = latent(image);
    denoise = Math.max(.1, 1 - .65 * Number(p.preserveStrength ?? .85));
    if (arch === 'krea2') {
      conditioning = second
        ? node('TextEncodeQwenImageEditPlus', { clip, prompt: text, vae, image1: image, image2: second })
        : node('TextEncodeQwenImageEdit', { clip, prompt: text, vae, image });
    } else {
      const ref = second ? node('ImageStitch', { image1: image, image2: second,
        direction: 'right', match_image_size: true, spacing_width: 0, spacing_color: 'black' }) : image;
      conditioning = node('ReferenceLatent', { conditioning, latent: second
        ? node('VAEEncode', { pixels: ref, vae }) : initial });
    }
  }
  for (const block of blocks) {
    owner = block;
    const p = { ...BLOCK_CATALOG[block.kind].defaultParams, ...block.params };
    if (block.kind === 'reference_character_lock') {
      const image = load(block.id, p.imagePath);
      const mark1 = usesMark1(loader.params, p);
      const ip = p.engineMode === 'ipadapter_plus' || (p.engineMode === 'auto' &&
        (mark1 || options?.installedCustomNodeIds?.includes('comfyui_ipadapter_plus') !== false));
      if (arch === 'illustrious' && ip) {
        const face = p.weightMode === 'face_and_style';
        // Older presets persist the generic ViT-H name. MARK1 uses the bigG projection.
        // Keep user-supplied bigG subdirectories and never download a missing weight.
        const vision = mark1 && !/bigg[-_ ]?14/i.test(String(p.clipVisionName)) ? BIG_G_VISION : p.clipVisionName;
        const clip_vision = node('CLIPVisionLoader', { clip_name: vision });
        const ipadapter = node('IPAdapterModelLoader', { ipadapter_file: p.ipadapterFile ||
          (mark1 ? NOOB_IPA : face ? 'ip-adapter-plus-face_sdxl_vit-h.safetensors' : 'ip-adapter-plus_sdxl_vit-h.safetensors') });
        model = node('IPAdapterAdvanced', { model, ipadapter, image, clip_vision, weight: p.weight,
          weight_type: face ? 'linear' : p.weightMode === 'composition' ? 'composition' : 'style transfer',
          combine_embeds: 'concat', start_at: p.startAt, end_at: p.endAt, embeds_scaling: 'V only' });
      } else if (arch === 'illustrious') {
        initial = latent(image);
        denoise = Math.max(.25, Math.min(.65, 1 - .75 * Number(p.weight)));
      } else {
        conditioning = node('ReferenceLatent', { conditioning, latent: latent(image) });
      }
    }
    if (block.kind === 'regional_multi_subject') {
      const feather = Number(p.overlapFeatherPx) / 2;
      const align = (x: number) => Math.round(x / 8) * 8;
      regionBoxes(block).forEach(([x,y,w,h], i) => {
        const prompt = String(p['region'+(i+1)+'Prompt'] ?? '').trim();
        if (!prompt) return;
        const region = node('CLIPTextEncode', { clip,
          text: arch === 'illustrious' ? normalizeDanbooruTags([], prompt).join(', ') : prompt });
        const left = Math.min(width-8, Math.max(0, align(x*width-feather)));
        const top = Math.min(height-8, Math.max(0, align(y*height-feather)));
        const area = node('ConditioningSetArea', { conditioning: region,
          width: Math.max(8, Math.min(width, align((x+w)*width+feather))-left),
          height: Math.max(8, Math.min(height, align((y+h)*height+feather))-top),
          x: left, y: top, strength: p['region'+(i+1)+'Strength'] });
        conditioning = node('ConditioningCombine', { conditioning_1: conditioning, conditioning_2: area });
      });
    }
  }
  if (arch === 'flux') {
    owner = loader;
    const schnell = loader.params.fluxVariant === 'schnell';
    const guidance = schnell && loader.params.guidance === 3.5 ? 1 : Number(loader.params.guidance ?? (schnell ? 1 : 3.5));
    if (!schnell || guidance > 1) conditioning = node('FluxGuidance', { conditioning, guidance });
  }
  return { model, conditioning, initial, denoise };
}
