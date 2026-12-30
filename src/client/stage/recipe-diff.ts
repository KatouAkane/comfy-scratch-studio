import type { GalleryArtworkRecord, QueueJobRecord } from '../../shared/types.js';

export type RecipeSide = Omit<Partial<GalleryArtworkRecord>,'arch'> & {arch?:QueueJobRecord['arch']};
export function isLoopWebp(url:string) {
  return /(?:\.|%2e)webp(?:$|[?&#])/i.test(url) || url.startsWith('data:image/webp');
}

// Kept self-contained so the standalone stage can embed the same comparison without React.
export function computeRecipeDiffItems(a:RecipeSide,b:RecipeSide) {
  const items:{label:string;before:string;after:string}[]=[];
  function add(label:string,x:unknown,y:unknown) {
    if (String(x??'')!==String(y??'')) items.push({label,before:String(x??'')||'无',after:String(y??'')||'无'});
  }
  add('Seed',a.seed,b.seed);
  add('架构',a.arch,b.arch);
  add('底座',a.baseModelName,b.baseModelName);
  add('档位',a.tier,b.tier);
  add('步数',a.totalSteps,b.totalSteps);
  add('LoRA',a.loraNames,b.loraNames);
  if (a.workspaceSnapshot && b.workspaceSnapshot) {
    function fields(side:RecipeSide) {
      const ast=side.workspaceSnapshot!;
      const seen=new Set<string>();
      const values:Record<string,string[]>={};
      let id:string|undefined=ast.rootHatId;
      // Gallery snapshots keep detached drafts. Only compare blocks on the active chain.
      while (id && !seen.has(id)) {
        seen.add(id);
        const block:import('../../shared/types.js').ScratchBlockNode|undefined=ast.blocks[id];
        if (!block) break;
        id=block.nextId;
        if (block.disabled) continue;
        const p=block.params;
        function put(key:string,value:unknown) {
          if(value!=null && value!=='') (values[key]??=[]).push(String(value));
        }
        switch(block.kind) {
          case 'sampler_single_pass':case 'sampler_second_pass_expert':
            put('CFG',p.cfg);put('采样器',p.samplerName);put('调度器',p.scheduler);put('Denoise',p.denoise);break;
          case 'latent_canvas_size':put('画幅',p.width+'×'+p.height);break;
          case 'model_flux_loader':put('引导',p.guidance);put('版本',p.fluxVariant);break;
          case 'image_load_inpaint_mask':put('羽化',p.featherPx);break;
          case 'image_load_img2img':put('图生图 Denoise',p.denoise);break;
          case 'reference_character_lock':put('锁脸',p.weight);break;
          case 'controlnet_guidance':put('ControlNet',p.strength);break;
          case 'video_motion_i2v':put('帧数',p.frameCount);break;
          case 'prompt_positive':put('提示词',p.text || p.tags);break;
          case 'prompt_negative':put('负向词',p.text || p.tags);break;
          case 'lora_stack_item':if(p.loraName)put('LoRA 权重',p.strengthModel);break;
          case 'image_instruction_edit':put('改图指令',p.instructionText);break;
          case 'regional_multi_subject':put('分区',[p.region1Prompt,p.region2Prompt,p.region3Prompt,p.region4Prompt]);break;
        }
      }
      return values;
    }
    const x=fields(a),y=fields(b);
    for(const label of new Set([...Object.keys(x),...Object.keys(y)])) add(label,x[label],y[label]);
  }
  return items;
}
