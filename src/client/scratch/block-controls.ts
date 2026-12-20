import type { RenderControlsArgs } from './block-control-types.js';
import { renderModelControls } from './ModelControls.js';
import { renderSamplingControls } from './SamplingControls.js';
import { renderImageControls } from './ImageControls.js';

export function renderBlockControls(args: RenderControlsArgs) {
  switch (args.block.kind) {
    case 'hat_workflow_entry':
    case 'model_flux_loader':
    case 'reference_character_lock':
    case 'regional_multi_subject':
    case 'image_instruction_edit':
    case 'video_motion_i2v':
    case 'model_krea2_loader':
    case 'model_illustrious_loader':
    case 'lora_stack_item':
      return renderModelControls(args);
    case 'prompt_positive':
    case 'prompt_negative':
    case 'latent_canvas_size':
    case 'sampler_single_pass':
    case 'sampler_second_pass_expert':
    case 'vae_unified_codec':
      return renderSamplingControls(args);
    case 'image_load_inpaint_mask':
    case 'image_load_img2img':
    case 'controlnet_guidance':
    case 'detailer_face_refine':
    case 'image_pixel_upscale':
    case 'image_output_stage':
      return renderImageControls(args);
    default:
      return null;
  }
}
