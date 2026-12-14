import type { BlockKind, UnifiedSlotType } from '../../shared/index.js';

/**
 * 萌新学习模式（v0.2.3 Wave 2B）展示层文案。
 * 只负责“用人话解释积木在干嘛”，不参与编译、不改变任何参数与红线。
 */
export interface ParamLearningCopy {
  readonly labelZh: string;
  readonly explainZh: string;
}

export interface BlockLearningCopy {
  /** 口语化外号，例如「画风大脑」 */
  readonly nicknameZh: string;
  /** 一句话讲清楚它负责什么 */
  readonly roleZh: string;
  /** 生活化比喻，帮助建立直觉 */
  readonly analogyZh: string;
  /** 新手小贴士（1~3 条） */
  readonly tipsZh: readonly string[];
  /** 参数小百科：paramKey -> 解释 */
  readonly params: Readonly<Record<string, ParamLearningCopy>>;
}

const SEED_COPY: ParamLearningCopy = {
  labelZh: '随机种子 Seed',
  explainZh: '同一个数字 + 同一套配方 = 同一张图；换个数字就是换一张。喜欢某张图就把种子记下来。',
};

export const NODE_XRAY: Record<BlockKind, [string,string]> = {
  hat_workflow_entry: ["工作流配置","档位 / Seed"],
  macro_custom_group: ['自制组合积木','内联展开 / 参数映射'],
  macro_quick_preset: ["预设展开","模型 / 条件 / 采样"],
  model_krea2_loader: ["UNETLoader + CLIPLoader + VAELoader · Qwen3VL","MODEL / CLIP / VAE"],
  model_flux_loader: ["UNETLoader + DualCLIPLoader + VAELoader + FluxGuidance","MODEL / CLIP / VAE / CONDITIONING"],
  model_illustrious_loader: ["CheckpointLoaderSimple","MODEL / CLIP / VAE"],
  lora_stack_item: ["LoraLoader","MODEL / CLIP"],
  prompt_positive: ["CLIPTextEncode","正向 CONDITIONING"],
  prompt_negative: ["CLIPTextEncode / ConditioningZeroOut","负向 CONDITIONING"],
  latent_canvas_size: ["EmptyLatentImage / EmptySD3LatentImage","LATENT"],
  sampler_single_pass: ["KSampler","LATENT"],
  sampler_second_pass_expert: ["KSampler","LATENT"],
  vae_unified_codec: ["VAEDecodeTiled","IMAGE"],
  image_load_inpaint_mask: ["LoadImage + LoadImageMask + VAEEncodeForInpaint","MASK / LATENT"],
  image_load_img2img: ["LoadImage + ImageScale + VAEEncode","LATENT"],
  controlnet_guidance: ["ControlNetLoader + ControlNetApplyAdvanced","CONDITIONING"],
  detailer_face_refine: ["ImageCrop + ImageCompositeMasked / FaceDetailer","IMAGE"],
  image_pixel_upscale: ["ImageScaleBy / ImageUpscaleWithModel","IMAGE"],
  image_output_stage: ["SaveImage","文件"],
  reference_character_lock: ["IPAdapterAdvanced / ReferenceLatent","MODEL / CONDITIONING"],
  regional_multi_subject: ["ConditioningSetArea + ConditioningCombine","分区防串色条件"],
  image_instruction_edit: ["TextEncodeQwenImageEdit / ReferenceLatent","CONDITIONING"],
  video_motion_i2v: ["WanImageToVideo + SaveAnimatedWEBP","循环 WebP"],
};

export const BLOCK_LEARNING_COPY: Readonly<Record<BlockKind, BlockLearningCopy>> = {
  hat_workflow_entry: {
    nicknameZh: '总开关',
    roleZh: '整条流水线的总开关：决定先让你看一眼再开跑，还是改完就自动出图，以及用哪一档画质。',
    analogyZh: '像相机上的模式拨盘，先拨好档位，再按快门。',
    tipsZh: [
      '刚上手建议保持「先审积木再跑」，每次都由你亲手点「生成」。',
      '显存紧张或第一次跑，就选「保底」档，稳稳出图再慢慢升档。',
    ],
    params: {
      tier: { labelZh: '画质档位', explainZh: '保底最稳、中档平衡、高档最清晰但也最慢。档位会自动带好安全的画纸尺寸。' },
      gateMode: { labelZh: '运行方式', explainZh: '先审再跑 = 你点「生成」才出图；自动直出 = 积木一改完就自动开画。' },
      seed: SEED_COPY,
      randomizeSeedOnRun: { labelZh: '每次换种子', explainZh: '打开后每次生成都会自动换一个种子，适合“抽卡”找灵感。' },
    },
  },
  macro_custom_group: {
    nicknameZh: '组合积木', roleZh: '把一段常用流程保存起来，在多个分镜中重复使用。',
    analogyZh: '像相机的自定义模式，只保留常用的旋钮。', tipsZh: ['原地拆开会保留当前的旋钮值。'],
    params: { labelZh: { labelZh: '名称', explainZh: '用于在积木箱里查找这组积木。' } },
  },
  macro_quick_preset: {
    nicknameZh: '一键配方',
    roleZh: '懒人包：点一下就把一整套好看的积木配方铺好，之后再按喜好慢慢改细节。',
    analogyZh: '像外卖套餐，先点个招牌套餐，吃着再决定加什么料。',
    tipsZh: ['电影感写实选 Krea 2 配方，二次元壁纸选 Illustrious 配方。'],
    params: {
      presetId: { labelZh: '配方', explainZh: '切换成另一套配方会替换主链积木，可以随时撤销（Ctrl+Z）。' },
    },
  },
  model_flux_loader: {
    nicknameZh: 'FLUX.1 双编码器底座', roleZh: 'Dev、Schnell 与 Kontext，支持 FP8 和 GGUF',
    analogyZh: '像两位分工的翻译，一位抓住关键词，另一位梳理长句。',
    tipsZh: ['Schnell 默认引导为 1。'], params: {
      fluxVariant: { labelZh:'版本', explainZh:'Dev追求细节，Schnell适合试稿，Kontext适合改图' },
      unetName: { labelZh:'主权重', explainZh:'画风的主体，内存紧张时可选量化文件' },
      clipName1: { labelZh:'编码器一', explainZh:'CLIP帮助理解短语' },
      clipName2: { labelZh:'编码器二', explainZh:'T5帮助理解长句中的关系' },
      vaeName: { labelZh:'显影器', explainZh:'将潜空间还原为可见像素' },
      weightDtype: { labelZh:'权重精度', explainZh:'优先匹配模型文件的精度' },
      guidance: { labelZh:'引导强度', explainZh:'越高越贴近描述，Schnell从1开始' },
    },
  },
  reference_character_lock: {
    nicknameZh: '角色特征锁', roleZh: '参考面部与画风，建议权重 0.65 至 0.80',
    analogyZh: '像给画师一张人物设定表，让不同镜头里的五官保持一致。',
    tipsZh: ['锁脸建议从 0.72 开始。'], params: {
      imagePath: { labelZh:'参考图', explainZh:'选清晰正脸并避免遮挡' },
      weight: { labelZh:'锁脸权重', explainZh:'从0.72开始，过高容易表情僵硬' },
      engineMode: { labelZh:'引擎', explainZh:'自动模式按架构选择可用的参考方式' },
      weightMode: { labelZh:'参考侧重', explainZh:'选择保留脸部、风格或构图' },
      startAt: { labelZh:'起始比例', explainZh:'越早介入越影响整体构图' },
      endAt: { labelZh:'结束比例', explainZh:'提前停止可让细节更自由' },
      identityTags: { labelZh:'身份词', explainZh:'写下发色、瞳色等不变特征' },
      clipVisionName: { labelZh:'视觉编码器', explainZh:'读取参考图的视觉特征' },
      ipadapterFile: { labelZh:'适配器', explainZh:'与视觉编码器和底座版本配套' },
    },
  },
  regional_multi_subject: {
    nicknameZh: '多主体分区提示词', roleZh: '按画幅划分角色和背景，控制交叠范围',
    analogyZh: '像给舞台贴上站位标记，每个人只读自己那份造型说明。',
    tipsZh: ['交叠宽度以像素为单位。'], params: {
      layoutMode: { labelZh:'分区布局', explainZh:'让每个人的描述只作用在指定区域' },
      overlapFeatherPx: { labelZh:'交叠像素', explainZh:'适当交叠可减轻分割线，过大会串色' },
      customBoxesJson: { labelZh:'坐标框', explainZh:'依次填写归一化的左、上、宽、高' },
      region1Prompt: { labelZh:'区域1描述', explainZh:'写这个区域独有的服饰和外貌' },
      region1Strength: { labelZh:'区域1强度', explainZh:'过大会压住全局描述' },
      region2Prompt: { labelZh:'区域2描述', explainZh:'写这个区域独有的服饰和外貌' },
      region2Strength: { labelZh:'区域2强度', explainZh:'过大会压住全局描述' },
      region3Prompt: { labelZh:'区域3描述', explainZh:'写这个区域独有的服饰和外貌' },
      region3Strength: { labelZh:'区域3强度', explainZh:'过大会压住全局描述' },
      region4Prompt: { labelZh:'区域4描述', explainZh:'写这个区域独有的服饰和外貌' },
      region4Strength: { labelZh:'区域4强度', explainZh:'过大会压住全局描述' },
    },
  },
  image_instruction_edit: {
    nicknameZh: '自然语言指令改图', roleZh: '单图修改或双图融合，推荐 Qwen Image Edit 或 FLUX Kontext',
    analogyZh: '像在照片背面写修图要求，先说要改的部分，再写保留项。',
    tipsZh: ['第二张图可用于服装参考。'], params: {
      imagePath: { labelZh:'主参考图', explainZh:'画面构图和光线的来源' },
      secondaryImagePath: { labelZh:'第二参考图', explainZh:'可选，用于借用服饰或构图' },
      instructionText: { labelZh:'改图指令', explainZh:'说清楚改什么和保留什么' },
      preserveStrength: { labelZh:'保留强度', explainZh:'越高越接近原图' },
    },
  },
  video_motion_i2v: {
    nicknameZh: '循环微动效', roleZh: '零显存视差运镜或 Wan 图生视频，导出循环 WebP',
    analogyZh: '像推拉相机拍一幅画，视差只移动镜头，Wan 还能让画里的人动起来。',
    tipsZh: ['Wan 使用单遍采样，需指定起始图。'], params: {
      engineMode: { labelZh:'动效引擎', explainZh:'视差移动画面，Wan生成新动作' },
      motionPreset: { labelZh:'运镜', explainZh:'轻推镜头比大幅平移更克制' },
      frameCount: { labelZh:'帧数', explainZh:'每增加4帧都会增加处理量' },
      fps: { labelZh:'帧率', explainZh:'帧数除以帧率就是时长' },
      loopSeamless: { labelZh:'无缝循环', explainZh:'让首尾动作平滑衔接' },
      motionAmplitude: { labelZh:'幅度', explainZh:'先试小幅度，减少边缘拉伸' },
      sourceImagePath: { labelZh:'起始图', explainZh:'选择本机输入图作为第一帧' },
      videoModelName: { labelZh:'视频模型', explainZh:'用与显存匹配的图生视频权重' },
      videoTextEncoderName: { labelZh:'视频编码器', explainZh:'将动作描述转成条件' },
      videoVaeName: { labelZh:'视频显影器', explainZh:'使用与视频模型配套的时序解码器' },
      motionPrompt: { labelZh:'动作描述', explainZh:'一次只描述一个缓慢动作' },
    },
  },
  model_krea2_loader: {
    nicknameZh: '画风大脑 · 写实派',
    roleZh: '决定这张图“像照片还是像电影”的大脑。Krea 2 听得懂一整段自然语言描述，擅长电影光影。',
    analogyZh: '像请了一位擅长实拍的摄影师，你只要把画面讲清楚就行。',
    tipsZh: [
      'Krea 2 用完整句子描述效果最好，不用写一堆逗号标签。',
      '它比较吃显存，组件会自动换入换出，第一次加载稍慢属于正常。',
    ],
    params: {
      unetName: { labelZh: '主模型文件', explainZh: '大脑本体。一般保持默认，除非你下载了别的 Krea 2 版本。' },
      clipName: { labelZh: '文字理解模块', explainZh: '负责把你的描述翻译成大脑听得懂的信号。' },
      vaeName: { labelZh: '显影模块', explainZh: '把草稿冲洗成图片用的，跟着底座走即可。' },
    },
  },
  model_illustrious_loader: {
    nicknameZh: '画风大脑 · 二次元',
    roleZh: '专画动漫插画的大脑，听得懂 Danbooru 标签（比如 1girl、long hair、smile）。',
    analogyZh: '像请了一位二次元画师，你报“发型、瞳色、表情、衣服”，它照单作画。',
    tipsZh: [
      '描述用一个个英文标签最准；直接打中文也行，会自动翻成英文标签。',
      '想画特定角色，配一张角色 LoRA「风格小贴纸」效果最好。',
    ],
    params: {
      ckptName: { labelZh: '底座文件', explainZh: '大脑本体，不同版本画风略有差异，可在「环境/底座」里下载更多。' },
      externalVaeName: { labelZh: '外挂显影模块', explainZh: '留空就用底座自带的，颜色发灰时才需要换。' },
    },
  },
  lora_stack_item: {
    nicknameZh: '风格小贴纸',
    roleZh: '给大脑贴一张小贴纸：某个角色、某种笔触或光影风格，浓度越高效果越明显。',
    analogyZh: '像给相机加滤镜，可以叠好几张，但叠太多容易“串味”。',
    tipsZh: [
      '浓度 0.6~0.8 最自然；超过 1.0 容易糊或变形。',
      '贴纸要和大脑同一派（Krea 2 / Illustrious），不同派的会被拒绝吸附。',
    ],
    params: {
      loraName: { labelZh: '贴纸文件', explainZh: '只认 .safetensors 安全格式，可点「搜 LoRA」在线找。' },
      strengthModel: { labelZh: '贴纸浓度', explainZh: '影响画面的程度。0 = 没贴，0.75 = 推荐，1.2 以上很容易崩。' },
      strengthClip: { labelZh: '对描述的影响', explainZh: '贴纸对文字理解的影响程度，一般和浓度保持一致。' },
      triggerWords: { labelZh: '暗号（触发词）', explainZh: '有些贴纸要在描述里写出这个词才会生效。' },
      autoInjectTriggers: { labelZh: '自动写暗号', explainZh: '打开后会自动把暗号加进描述，不用你手动抄。' },
    },
  },
  prompt_positive: {
    nicknameZh: '你想让它长什么样',
    roleZh: '用文字告诉 AI 你想看到什么：谁、在哪、穿什么、什么表情、什么光线。写得越具体越听话。',
    analogyZh: '像给画师写需求单，“好看点”不如“夕阳下回眸、白发红瞳、微笑”。',
    tipsZh: [
      '按「主体 → 外貌 → 动作表情 → 服装 → 场景 → 光线镜头」的顺序写，最不容易漏。',
      'Illustrious 下可以直接打中文，比如「马尾」，回车会自动变成 ponytail。',
    ],
    params: {
      text: { labelZh: '画面描述', explainZh: '写一段完整的话。Krea 2 用它最准。' },
      tags: { labelZh: '标签胶囊', explainZh: '一个个短标签。点胶囊能把它加强 1.15 倍，强调重点。' },
      autoQualityPrefix: { labelZh: '自动画质咒语', explainZh: '自动在最前面加上 masterpiece、best quality 等画质词。' },
    },
  },
  prompt_negative: {
    nicknameZh: '千万别画成这样',
    roleZh: '列出你不想要的东西：崩坏的手、水印、模糊、多余手指……AI 会尽量躲开。',
    analogyZh: '像告诉画师“别画歪、别签名、别糊”。',
    tipsZh: [
      'Krea 2 锁在听话程度 1.0 时，这块会自动跳过以省算力，属于正常。',
      '修手时可以加 bad hands、extra digits、fused fingers。',
    ],
    params: {
      text: { labelZh: '避坑描述', explainZh: '用逗号分隔你不想要的内容。' },
      tags: { labelZh: '避坑标签', explainZh: '常用的有 lowres、bad anatomy、worst quality、blurry。' },
    },
  },
  latent_canvas_size: {
    nicknameZh: '画纸大小',
    roleZh: '先决定画纸多大、横着还是竖着。画纸越大越清晰，但也越吃显存、越慢。',
    analogyZh: '像挑一张 A4 还是 A3 的画纸，纸大能画更多细节。',
    tipsZh: ['推荐勾选「跟随档位」，尺寸会自动落在显卡吃得消的安全范围。'],
    params: {
      width: { labelZh: '宽度', explainZh: '画纸宽多少像素。必须是 64 的倍数。' },
      height: { labelZh: '高度', explainZh: '画纸高多少像素。宽 > 高是横图，反过来是竖图。' },
      followHardwareTier: { labelZh: '跟随档位', explainZh: '自动跟着「保底/中档/高档」选尺寸，最省心也最安全。' },
      batchSize: { labelZh: '一次几张', explainZh: '固定为 1 张，想多抽几张请用「连抽」。' },
    },
  },
  sampler_single_pass: {
    nicknameZh: '动笔画画的手',
    roleZh: '真正开始画画的一步：从一片雪花噪点出发，一遍遍“擦”出清晰的画面。',
    analogyZh: '像雕刻家从一块石头里一刀刀凿出雕像，步数就是凿几刀。',
    tipsZh: [
      'Krea 2 用 12 步就够；Illustrious 一般 20~28 步。',
      '听话程度（CFG）不是越高越好，太高画面会发硬、发脏。',
    ],
    params: {
      steps: { labelZh: '步数', explainZh: '擦几遍。步数多更细致但更慢，超过推荐值提升不明显。' },
      cfg: { labelZh: '听话程度 CFG', explainZh: '越高越死板地照描述画。Krea 2 锁在 1.0 速度最快；Illustrious 常用 5~7。' },
      samplerName: { labelZh: '画笔手法', explainZh: 'euler 稳定好用；dpmpp_2m 细节更多；带 ancestral 的每次结果更随机。' },
      scheduler: { labelZh: '下笔节奏', explainZh: '决定每一步擦掉多少噪点。simple / karras 都是稳妥选择。' },
      denoise: { labelZh: '重绘幅度', explainZh: '1 = 从零开始画；0.3 = 在原图上小修小补。' },
      seed: SEED_COPY,
    },
  },
  sampler_second_pass_expert: {
    nicknameZh: '二次精修的手',
    roleZh: '第一遍画完后再细修一遍，更细腻，但会慢很多，还可能让显卡卡住。',
    analogyZh: '像画完再拿细笔描一遍，好看但费时间。',
    tipsZh: ['新手先别加；想更清晰优先用「放大镜」（纯像素放大），又快又稳。'],
    params: {
      steps: { labelZh: '精修步数', explainZh: '第二遍擦几次，一般 6~10 步。' },
      denoise: { labelZh: '精修幅度', explainZh: '越大改动越多。0.3~0.45 只修细节，不改构图。' },
    },
  },
  vae_unified_codec: {
    nicknameZh: '显影液',
    roleZh: '把 AI 脑子里的“草稿”冲洗成你能看到的图片。安全参数已锁好，不用动它。',
    analogyZh: '像冲洗胶卷的显影液，没有它就只有一卷看不见的底片。',
    tipsZh: ['分块大小锁在 512/64 是为了防止显卡解码时卡死，请不要尝试调低。'],
    params: {
      tileSize: { labelZh: '分块大小', explainZh: '一次冲洗多大一块。锁定 512，调小会卡死。' },
      overlap: { labelZh: '分块重叠', explainZh: '块与块之间的接缝宽度。锁定 64。' },
    },
  },
  image_load_inpaint_mask: {
    nicknameZh: '局部修改笔',
    roleZh: '只改图里你涂过的地方，比如修手、换表情，其它部分保持原样。',
    analogyZh: '像用修正液只涂掉写错的那几个字，再重新写一遍。',
    tipsZh: [
      '涂抹范围稍微比要改的地方大一圈，接缝更自然。',
      'Krea 2 涂抹超过 25% 会锁住听话程度保护显存，这是安全设计。',
    ],
    params: {
      imagePath: { labelZh: '原图', explainZh: '要被修改的那张图。' },
      maskPath: { labelZh: '涂抹遮罩', explainZh: '你涂过的区域会被重画，没涂的保持不变。' },
      maskAreaRatio: { labelZh: '涂抹占比', explainZh: '涂了整张图的百分之多少。越大改动越多，也越吃显存。' },
    },
  },
  image_load_img2img: {
    nicknameZh: '照着这张画',
    roleZh: '给 AI 一张参考图，让它照着构图和配色重新画一遍。改动幅度越大，越不像原图。',
    analogyZh: '像把一张照片垫在描图纸下面，照着轮廓重新上色。',
    tipsZh: ['改动幅度 0.3 小改、0.6 换风格、0.9 几乎重画。'],
    params: {
      imagePath: { labelZh: '参考图', explainZh: '被参照的原图，会自动缩放到安全画幅。' },
      denoise: { labelZh: '改动幅度', explainZh: '越大越自由、越不像原图；越小越忠实原图。' },
      scaleToTierCanvas: { labelZh: '对齐画纸', explainZh: '自动把参考图缩放到当前档位的安全尺寸，避免爆显存。' },
    },
  },
  controlnet_guidance: {
    nicknameZh: '描线板',
    roleZh: '锁住参考图的线条、姿势或远近关系，让新图乖乖按这个骨架来画。',
    analogyZh: '像给画师一张骨架草图：“动作照这个来，别的你自由发挥”。',
    tipsZh: ['想保留动作选骨架，想保留轮廓选线稿/边缘，想保留前后层次选景深。'],
    params: {
      strength: { labelZh: '描线力度', explainZh: '越高越严格照着骨架画；0.6~0.8 自然又听话。' },
      preprocessor: { labelZh: '提取方式', explainZh: '从参考图里提取什么：边缘线、骨架姿势、远近深度或动漫线稿。' },
      endPercent: { labelZh: '管到第几步', explainZh: '描线板只在前面这部分步数里起作用，后面放手让 AI 自由补细节。' },
    },
  },
  detailer_face_refine: {
    nicknameZh: '美颜修脸',
    roleZh: '出图后单独把脸和焦点区域修得更清楚，减少五官崩坏。',
    analogyZh: '像拍完照再用修图软件把脸部细节修精致。',
    tipsZh: ['保底/中档默认走零采样锐化，不会增加卡死风险。'],
    params: {
      engineMode: { labelZh: '修脸方式', explainZh: '零采样锐化最稳；原生局部重绘更细但更慢（仅高档）。' },
      focusPreset: { labelZh: '修哪里', explainZh: '默认修画面中上部的人脸区域，也可以框选自定义位置。' },
    },
  },
  image_pixel_upscale: {
    nicknameZh: '放大镜',
    roleZh: '画完后把图片放大变清晰，不重新画，几乎不增加显存压力。',
    analogyZh: '像把照片拿去冲洗成大尺寸，内容不变只是更大更清楚。',
    tipsZh: ['保底档 + 放大镜，是又快又稳拿到高清图的黄金组合。'],
    params: {
      scaleBy: { labelZh: '放大倍数', explainZh: '1.5 倍最常用，2 倍更大但文件也更大。' },
      mode: { labelZh: '放大方式', explainZh: '普通缩放最快；用 ESRGAN 类放大模型边缘更锐利。' },
      upscaleModelName: { labelZh: '放大模型', explainZh: '选择 ESRGAN 类放大模型时才会用到。' },
    },
  },
  image_output_stage: {
    nicknameZh: '相框 · 保存',
    roleZh: '把画好的图存进作品文件夹，并推送到预览舞台给你看。',
    analogyZh: '像把照片装进相框挂到墙上，一张都不会丢。',
    tipsZh: ['所有成图都会进「画廊」，重启也不丢，还能一键恢复当时的配方。'],
    params: {
      filenamePrefix: { labelZh: '文件名前缀', explainZh: '保存文件名的开头，方便你在文件夹里找到。' },
    },
  },
};

export interface SlotGhostCopy {
  readonly needZh: string;
  readonly optionalZh: string;
}

/** 待接插槽虚影（Ghost Slot）引导文案，按统一槽口类型给出。 */
export const SLOT_GHOST_COPY: Readonly<Record<UnifiedSlotType, SlotGhostCopy>> = {
  MODEL_PIPE: { needZh: '这里要接一个「画风大脑」（模型底座）', optionalZh: '可以接一个「画风大脑」' },
  LORA_CHAIN: { needZh: '这里要叠一张「风格小贴纸」', optionalZh: '想加角色或画风？可以叠一张「风格小贴纸」，不接也能画' },
  CONDITIONING_TEXT: { needZh: '这里要接「你想让它长什么样」的描述', optionalZh: '可以接一段「千万别画成这样」的避坑描述' },
  LATENT_TENSOR: { needZh: '这里要接一张「画纸」（画幅尺寸）', optionalZh: '可以接一张「画纸」' },
  VAE_UNIFIED: { needZh: '这里要接「显影液」通道，通常画风大脑自带', optionalZh: '可以接「显影液」通道' },
  IMAGE_PIXELS: { needZh: '这里需要一张图片', optionalZh: '可以接一张参考图片' },
  MASK_ALPHA: { needZh: '这里需要一张涂好的遮罩', optionalZh: '可以接一张涂好的遮罩' },
};

export interface ChainGhostSuggestion {
  readonly kind: BlockKind;
  readonly required: boolean;
  readonly hintZh: string;
}

/**
 * 主链缺件诊断：返回必需但缺失的积木，以及（主链完整时）最多两条可选进阶建议。
 * 纯函数，便于 SSR 与单测。
 */
export function computeChainGhostSuggestions(
  chainKinds: readonly BlockKind[],
  chainArch: 'flux' | 'krea2' | 'illustrious' | 'universal',
): readonly ChainGhostSuggestion[] {
  const has = (kind: BlockKind) => chainKinds.includes(kind);
  const out: ChainGhostSuggestion[] = [];
  if (!has('model_flux_loader') && !has('model_krea2_loader') && !has('model_illustrious_loader')) {
    out.push({
      kind: chainArch === 'flux' ? 'model_flux_loader' : chainArch === 'illustrious' ? 'model_illustrious_loader' : 'model_krea2_loader',
      required: true,
      hintZh: '还差一个「画风大脑」，没有它 AI 不知道该用什么画风来画',
    });
  }
  if (!has('prompt_positive')) {
    out.push({ kind: 'prompt_positive', required: true, hintZh: '还差「你想让它长什么样」，先用一句话描述画面吧' });
  }
  if (!has('latent_canvas_size') && !has('image_load_img2img')) {
    out.push({ kind: 'latent_canvas_size', required: true, hintZh: '还差一张「画纸」，决定图有多大、横着还是竖着' });
  }
  if (!has('sampler_single_pass')) {
    out.push({ kind: 'sampler_single_pass', required: true, hintZh: '还差「动笔画画的手」，没有它就不会真正开画' });
  }
  if (!has('vae_unified_codec')) {
    out.push({ kind: 'vae_unified_codec', required: true, hintZh: '还差「显影液」，没有它草稿冲洗不成图片' });
  }
  if (!has('image_output_stage')) {
    out.push({ kind: 'image_output_stage', required: true, hintZh: '还差「相框 · 保存」，画好的图需要有地方放' });
  }
  if (out.length > 0) return out;
  if (!has('lora_stack_item')) {
    out.push({ kind: 'lora_stack_item', required: false, hintZh: '可选：叠一张「风格小贴纸」，换角色或画风' });
  }
  if (!has('image_pixel_upscale')) {
    out.push({ kind: 'image_pixel_upscale', required: false, hintZh: '可选：接一个「放大镜」，出图后更清晰' });
  }
  return out.slice(0, 2);
}

export const LEARNING_MODE_STORAGE_KEY = 'comfy-scratch.learning-mode.v1';
