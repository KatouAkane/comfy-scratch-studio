import {
  applyHardwareTierToWorkspace,
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
  HARDWARE_TIER_PRESETS,
  isHardwareTierId,
  isQuickStylePresetId,
  QUICK_STYLE_PRESETS,
  resolveHardwareTierId,
} from '../../compiler/index.js';
import { firstLastWeights, safeFirstLastFramePath } from '../../compiler/motion.js';
import { directorParameters } from '../director-schema.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import {
  areArchitecturesCompatible,
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  getOrderedActiveChain,
  sanitizeAngleBracketsForToolText,
  formatPromptPreviewForRender,
  resolveEffectiveSharedDirForTools,
  probeBackendTruth,
  formatBackendTruthLine,
  summarizeWorkspaceForModel,
  resolveBuiltInWorkspaceId,
  applyPresetWithDiffAndOptionalPreservation,
  autoFixDiagnosticsOnAst,
  generateUniqueBlockId,
} from './common.js';

export function createWorkspaceTools(controller: HostToolsController) {
  const workspaceGetTool: ToolDefinition = {
    name: 'comfy_workspace_get',
    description:
      'Read the current Scratch block workspace AST, active architecture (Krea 2 Turbo / Illustrious / FLUX.1), RX 9070 XT 16G compile diagnostics, queue status, and optionally installed local models/LoRAs.',
    parameters: {
      type: 'object',
      properties: {
        includeModels: {
          type: 'boolean',
          description: 'When true, also scan ComfyUI-Shared for local UNet/Checkpoint/LoRA/VAE files.',
        },
        includeRawAst: {
          type: 'boolean',
          description: 'When true, include the full ScratchWorkspaceAst JSON object.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'object' },
          backendState: { type: 'string' },
          backendInfo: { type: 'object' },
          queueDepth: { type: 'integer' },
          idleQueueDepth: { type: 'integer' },
          recoveryOfferCount: { type: 'integer' },
          models: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          workspace: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        },
        required: ['ok', 'summary', 'backendState', 'queueDepth', 'idleQueueDepth', 'recoveryOfferCount'],
      },
      render(rawArgs, rawValue): ContentBlock[] {
        const args = asRecord(rawArgs);
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        const baseW = Number(summary.baseWidth ?? 0);
        const baseH = Number(summary.baseHeight ?? 0);
        const outW = Number(summary.outputWidth ?? baseW);
        const outH = Number(summary.outputHeight ?? baseH);
        const resText =
          baseW > 0 && baseH > 0
            ? outW !== baseW || outH !== baseH
              ? `${baseW}x${baseH} -> ${outW}x${outH}`
              : `${baseW}x${baseH}`
            : 'auto';

        const activeBlocks = Array.isArray(summary.activeBlocks)
          ? (summary.activeBlocks as Array<Record<string, unknown>>)
          : [];
        const comfyNodes = Array.isArray(summary.comfyNodes)
          ? (summary.comfyNodes as Array<Record<string, unknown>>)
          : [];

        const injectedTriggers = Array.isArray(summary.injectedTriggers)
          ? (summary.injectedTriggers as string[])
          : [];
        const outputPrefixes = Array.isArray(summary.outputFilenamePrefixes)
          ? (summary.outputFilenamePrefixes as string[])
          : [];
        const includeFullRaw = args.includeRawAst === true;

        const lines = [
          `Workspace: ${sanitizeAngleBracketsForToolText(String(summary.title ?? ''))} (${String(summary.workspaceId ?? '')})`,
          `Arch: ${String(summary.arch ?? '')} | Tier: ${String(summary.tierLabelZh ?? summary.tier ?? '')} | Resolution: ${resText} | Steps: ${String(summary.steps ?? '')} | CFG: ${String(summary.cfg ?? '')} | Sampler: ${String(summary.samplerName ?? '')}/${String(summary.scheduler ?? '')} | Seed: ${String(summary.seed ?? '')} | Gate: ${String(summary.gateMode ?? '')}`,
          ...(outputPrefixes.length > 0 ? [`Output Filename Prefix: ${outputPrefixes.join(', ')}`] : []),
          `Compile: ${summary.compileOk === true ? 'OK' : 'BLOCKED'} — ${sanitizeAngleBracketsForToolText(String(summary.compileSummaryZh ?? ''))}`,
          `Backend: ${formatBackendTruthLine(value.backendInfo, String(value.backendState ?? ''))} | Queue: ${String(value.queueDepth ?? 0)} | IdleQueue: ${String(value.idleQueueDepth ?? 0)}`,
        ];

        if (activeBlocks.length > 0) {
          const blockChainText = activeBlocks
            .map(
              (b) =>
                `${String(b.id ?? '')}:${String(b.kind ?? '')}${b.disabled === true ? '(off)' : ''}`,
            )
            .join(' -> ');
          lines.push(`Scratch Blocks (${activeBlocks.length}): ${blockChainText}`);
        }
        if (comfyNodes.length > 0) {
          const nodeGraphText = comfyNodes
            .map((n) => `#${String(n.nodeId ?? '')}:${String(n.classType ?? '')}`)
            .join(', ');
          lines.push(`Compiled ComfyUI Nodes (${comfyNodes.length}): ${nodeGraphText}`);
        }

        if (typeof summary.positivePrompt === 'string' && summary.positivePrompt.trim()) {
          const posText = includeFullRaw
            ? sanitizeAngleBracketsForToolText(summary.positivePrompt)
            : formatPromptPreviewForRender(summary.positivePrompt, 260);
          lines.push(
            `Positive Prompt (len=${summary.positivePrompt.length} chars, rawPromptIncluded=${String(includeFullRaw)}): ${posText}`,
          );
        }
        if (injectedTriggers.length > 0) {
          const compiledPos = String(summary.compiledPositivePrompt ?? summary.positivePrompt ?? '');
          lines.push(
            `Injected LoRA Triggers (${injectedTriggers.length}): ${sanitizeAngleBracketsForToolText(injectedTriggers.join(', '))} -> Compiled Positive (len=${compiledPos.length} chars): ${formatPromptPreviewForRender(compiledPos, 260)}`,
          );
        }
        if (typeof summary.negativePrompt === 'string' && summary.negativePrompt.trim()) {
          const negText = includeFullRaw
            ? sanitizeAngleBracketsForToolText(summary.negativePrompt)
            : formatPromptPreviewForRender(summary.negativePrompt, 180);
          lines.push(
            `Negative Prompt (len=${summary.negativePrompt.length} chars, rawPromptIncluded=${String(includeFullRaw)}): ${negText}`,
          );
        }

        if (value.models && typeof value.models === 'object' && !Array.isArray(value.models)) {
          const m = asRecord(value.models);
          const fmtList = (arr: unknown): string => {
            if (!Array.isArray(arr) || arr.length === 0) return '(0)';
            const strs = arr.map((x) => String(x));
            return `(${strs.length}) ${strs.slice(0, 12).join(', ')}${strs.length > 12 ? ` … (+${strs.length - 12} more)` : ''}`;
          };
          lines.push(
            `Local Models Scan [sharedRoot=${String(m.sharedRoot ?? '')}, directoryExists=${String(m.directoryExists === true)}]:`,
            `  checkpoints=${fmtList(m.checkpoints)} | unet=${fmtList(m.unetModels)} | clip=${fmtList(m.clipModels)} | vae=${fmtList(m.vaeModels)} | loras=${fmtList(m.loras)} | upscale=${fmtList(m.upscaleModels)}`,
          );
        }

        if (value.workspace && typeof value.workspace === 'object' && !Array.isArray(value.workspace)) {
          lines.push(
            `Raw ScratchWorkspaceAst JSON:\n${sanitizeAngleBracketsForToolText(JSON.stringify(value.workspace, null, 2))}`,
          );
        }

        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        return {
          toolKind: 'workspace_get',
          title: summary.title ?? '',
          arch: summary.arch ?? 'krea2',
          tier: summary.tier ?? 'balanced_864p',
          gateMode: summary.gateMode ?? 'review_first',
          compileOk: summary.compileOk === true,
          backendState: value.backendState ?? 'cold_stopped',
          blockCount: Array.isArray(summary.activeBlocks) ? summary.activeBlocks.length : 0,
        };
      },
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const ast = controller.getWorkspace();
      const compiled = compileWorkspaceAst(ast);
      const backendInfo = await probeBackendTruth(controller, exec.signal);
      let models: Record<string, unknown> | null = null;
      if (args.includeModels === true) {
        const sharedDir = await resolveEffectiveSharedDirForTools(controller);
        const warm =
          controller.processManager.state === 'ready_idle' ||
          controller.processManager.state === 'executing';
        const catalog = await controller.comfyClient.discoverModels(sharedDir, {
          queryObjectInfo: warm,
        });
        throwIfAborted(exec.signal);
        models = {
          sharedRoot: catalog.sharedRoot,
          directoryExists: catalog.directoryExists,
          unetModels: [...catalog.unetModels],
          clipModels: [...catalog.clipModels],
          vaeModels: [...catalog.vaeModels],
          checkpoints: [...catalog.checkpoints],
          loras: [...catalog.loras],
          upscaleModels: [...catalog.upscaleModels],
        };
      }
      return {
        ok: true,
        summary: summarizeWorkspaceForModel(ast, compiled),
        backendState: controller.processManager.state,
        backendInfo,
        queueDepth: controller.queueScheduler.getQueueDepth(),
        idleQueueDepth: controller.queueScheduler.getIdleQueueDepth(),
        recoveryOfferCount: controller.queueScheduler.getRecoveryOffersSnapshot().length,
        models,
        workspace: args.includeRawAst === true ? ast : null,
      };
    },
  };

  const workspacePatchTool: ToolDefinition = {
    name: 'comfy_workspace_patch',
    description:
      'Direct composition with openposeSkeleton, regionAlignment or cameraLighting via the corresponding action. ' +
      'Atomically assemble or edit Scratch blocks (apply Krea 2 / Illustrious quick preset, switch RX 9070 XT safety tier, update positive/negative prompts, seed/steps/cfg, add compatible LoRA, remove blocks, or auto-fix redlines). Compiles immediately and NEVER starts generation or flips gateMode to auto_run. For new or niche characters beyond the base model training cutoff (~2024), use comfy_lora_search with character aliases or trending to find a .safetensors LoRA for user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        ...directorParameters,
        action: { ...directorParameters.action, enum: [...directorParameters.action.enum, 'configure_live_sketch', 'bind_first_last_frames'] },
        firstLastFrames: {
          type: 'object',
          description: 'Review a high-tier video_motion_i2v binding without queuing. Input paths: 512 characters max. Frames: 9–65 (4k+1); FPS: 1–60. Execution requires 24 GiB measured GPU VRAM.',
          properties: {
            startImagePath: { type: 'string' },
            endImagePath: { type: 'string' },
            orientation: { type: 'string', enum: ['landscape', 'portrait'] },
            frameCount: { type: 'integer' },
            fps: { type: 'number' },
          },
          required: ['startImagePath', 'endImagePath'],
          additionalProperties: false,
        },
        presetId: {
          type: 'string',
          description:
            'Optional built-in quick preset ID (break_dimension_cinema_lighting / delicate_brush_anime_wallpaper / style_wash_low_denoise / minimax_h3_anime_slider_high / minimax_h3_anime_slider_low) or saved custom_* preset ID / Chinese title to expand onto the canvas.',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional RX 9070 XT hardware safety tier.',
        },
        positivePrompt: {
          type: 'string',
          description: 'Updated positive prompt text (natural language for Krea 2 or comma-separated Danbooru tags for Illustrious).',
        },
        negativePrompt: {
          type: 'string',
          description: 'Updated negative prompt text.',
        },
        seed: {
          type: 'integer',
          description: 'Deterministic positive integer seed.',
        },
        steps: {
          type: 'integer',
          description: 'Sampling steps override.',
        },
        cfg: {
          type: 'number',
          description: 'CFG scale (note: Krea 2 Turbo locks cfg=1.0 unless expert override is explicitly enabled without large mask).',
        },
        addLora: {
          type: 'object',
          properties: {
            loraName: { type: 'string', description: 'Local .safetensors LoRA filename.' },
            arch: { type: 'string', enum: ['krea2', 'illustrious', 'flux'] },
            strengthModel: { type: 'number' },
            strengthClip: { type: 'number' },
            triggerWords: { type: 'array', items: { type: 'string' } },
            autoInjectTriggers: { type: 'boolean' },
          },
          required: ['loraName'],
          additionalProperties: false,
        },
        img2img: {
          type: 'object',
          properties: {
            imagePath: {
              type: 'string',
              description: 'Relative filename inside ComfyUI input directory for Img2Img.',
            },
            denoise: {
              type: 'number',
              description: 'Denoise strength (0.10 to 1.00; e.g. 0.62 for style transfer).',
            },
            scaleToTierCanvas: { type: 'boolean' },
          },
          required: ['imagePath'],
          additionalProperties: false,
        },
        controlnet: {
          type: 'object',
          properties: {
            imagePath: {
              type: 'string',
              description: 'Relative filename inside ComfyUI input directory for ControlNet.',
            },
            controlNetName: {
              type: 'string',
              description: 'ControlNet .safetensors filename (e.g. controlnet-union-sdxl-promax.safetensors).',
            },
            preprocessor: {
              type: 'string',
              enum: ['none', 'canny_native', 'openpose_dw', 'depth_anything_v2', 'lineart_anime'],
            },
            strength: { type: 'number' },
            startPercent: { type: 'number' },
            endPercent: { type: 'number' },
          },
          required: ['imagePath'],
          additionalProperties: false,
        },
        faceDetailer: {
          type: 'object',
          properties: {
            engineMode: {
              type: 'string',
              enum: ['zero_sampler_enhance', 'native_crop_512', 'impact_pack_yolo'],
            },
            focusPreset: {
              type: 'string',
              enum: ['portrait_upper_center', 'center_square', 'custom_box'],
            },
            denoise: { type: 'number' },
            featherPx: { type: 'integer' },
          },
          additionalProperties: false,
        },
        pixelUpscale: {
          type: 'object',
          properties: {
            enabled: {
              type: 'boolean',
              description: 'Enable or remove pure pixel post-upscale block (no second KSampler).',
            },
            scaleBy: {
              type: 'number',
              description: 'Upscale multiplier (e.g. 1.5 for 1536x864 -> 2304x1296).',
            },
            upscaleMethod: {
              type: 'string',
              enum: ['lanczos', 'bicubic', 'bilinear', 'nearest-exact', 'area'],
            },
          },
          required: ['enabled'],
          additionalProperties: false,
        },
        preserveCustomBlocks: {
          type: 'boolean',
          description:
            'When applying presetId, set true to preserve compatible user-added post-processing blocks (e.g. image_pixel_upscale / detailer_face_refine) instead of replacing them.',
        },
        removeBlockIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Non-root block IDs to detach/remove from the active chain.',
        },
        autoFixGuardrails: {
          type: 'boolean',
          description: 'When true, automatically repairs BLOCK-level RX 9070 XT guardrail violations.',
        },
        noteZh: {
          type: 'string',
          description: 'Short human-readable Chinese summary of this block edit.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          applied: { type: 'boolean' },
          openposeAsset: { type: 'string' },
          alignedBoxes: { type:'array',items:{type:'array',items:{type:'number'}} },
          cameraPromptFragment: {type:'string'},
          presetStatus: { type: 'string' },
          actionSummaryZh: { type: 'string' },
          changedBlockIds: { type: 'array', items: { type: 'string' } },
          removedBlockIds: { type: 'array', items: { type: 'string' } },
          preservedBlockIds: { type: 'array', items: { type: 'string' } },
          rejectedReasonZh: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          summary: { type: 'object' },
          submittedToQueue: { type: 'boolean' },
        },
        required: ['ok', 'applied', 'actionSummaryZh', 'changedBlockIds', 'rejectedReasonZh', 'summary', 'submittedToQueue'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        const changedIds = Array.isArray(value.changedBlockIds)
          ? (value.changedBlockIds as string[])
          : [];
        const removedIds = Array.isArray(value.removedBlockIds)
          ? (value.removedBlockIds as string[])
          : [];
        const injectedTriggers = Array.isArray(summary.injectedTriggers)
          ? (summary.injectedTriggers as string[])
          : [];
        const outputPrefixes = Array.isArray(summary.outputFilenamePrefixes)
          ? (summary.outputFilenamePrefixes as string[])
          : [];
        const baseW = Number(summary.baseWidth ?? 0);
        const baseH = Number(summary.baseHeight ?? 0);
        const outW = Number(summary.outputWidth ?? baseW);
        const outH = Number(summary.outputHeight ?? baseH);
        const resText =
          baseW > 0 && baseH > 0
            ? outW !== baseW || outH !== baseH
              ? `${baseW}x${baseH} -> ${outW}x${outH}`
              : `${baseW}x${baseH}`
            : 'auto';
        const presetTag =
          typeof value.presetStatus === 'string' && value.presetStatus !== 'not_requested'
            ? ` [preset=${value.presetStatus}]`
            : '';

        const lines = [
          `Patch ${value.applied === true ? 'applied' : 'rejected'}${presetTag}: ${sanitizeAngleBracketsForToolText(String(value.actionSummaryZh ?? ''))}`,
          `Changed Blocks (${changedIds.length}): ${changedIds.length > 0 ? changedIds.join(', ') : '(none — idempotent no-op)'}`,
          ...(removedIds.length > 0
            ? [
                `Removed Blocks (${removedIds.length}): ${removedIds.join(', ')} (可传 preserveCustomBlocks=true 保留自定义放大/精修积木，或用 pixelUpscale 重建)`,
              ]
            : []),
          `Arch: ${String(summary.arch ?? '')} | Tier: ${String(summary.tierLabelZh ?? '')} | Resolution: ${resText} | Steps: ${String(summary.steps ?? '')} | CFG: ${String(summary.cfg ?? '')} | Sampler: ${String(summary.samplerName ?? '')}/${String(summary.scheduler ?? '')} | Seed: ${String(summary.seed ?? '')} | Gate: ${String(summary.gateMode ?? '')}`,
          ...(outputPrefixes.length > 0 ? [`Output Filename Prefix: ${outputPrefixes.join(', ')}`] : []),
          `Compile: ${summary.compileOk === true ? 'PASS' : 'BLOCK'} — ${sanitizeAngleBracketsForToolText(String(summary.compileSummaryZh ?? ''))}`,
        ];
        if (typeof summary.positivePrompt === 'string' && summary.positivePrompt.trim()) {
          lines.push(
            `Positive Prompt (len=${summary.positivePrompt.length} chars, rawPromptIncluded=false): ${formatPromptPreviewForRender(summary.positivePrompt, 260)}`,
          );
        }
        if (injectedTriggers.length > 0) {
          const compiledPos = String(summary.compiledPositivePrompt ?? summary.positivePrompt ?? '');
          lines.push(
            `Injected LoRA Triggers (${injectedTriggers.length}): ${sanitizeAngleBracketsForToolText(injectedTriggers.join(', '))} -> Compiled Positive (len=${compiledPos.length} chars): ${formatPromptPreviewForRender(compiledPos, 260)}`,
          );
        }
        if (typeof summary.negativePrompt === 'string' && summary.negativePrompt.trim()) {
          lines.push(
            `Negative Prompt (len=${summary.negativePrompt.length} chars, rawPromptIncluded=false): ${formatPromptPreviewForRender(summary.negativePrompt, 180)}`,
          );
        }
        if (typeof value.rejectedReasonZh === 'string' && value.rejectedReasonZh) {
          lines.push(`Rejection: ${sanitizeAngleBracketsForToolText(value.rejectedReasonZh)}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const summary = asRecord(value.summary);
        return {
          toolKind: 'workspace_patch',
          applied: value.applied === true,
          actionSummaryZh: value.actionSummaryZh ?? '',
          arch: summary.arch ?? 'krea2',
          tier: summary.tier ?? 'balanced_864p',
          gateMode: summary.gateMode ?? 'review_first',
          compileOk: summary.compileOk === true,
          changedBlockIds: Array.isArray(value.changedBlockIds) ? value.changedBlockIds : [],
          diagnosticsCount: Array.isArray(summary.diagnostics) ? summary.diagnostics.length : 0,
          promptPreview:
            typeof summary.positivePrompt === 'string'
              ? summary.positivePrompt.length > 110
                ? `${summary.positivePrompt.slice(0, 110).trimEnd()}…`
                : summary.positivePrompt
              : '',
          rejectedReasonZh: value.rejectedReasonZh ?? null,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      let working: ScratchWorkspaceAst = controller.getWorkspace();
      if (args.action === 'configure_live_sketch') {
        return { ok: true, applied: false, actionSummaryZh: '草图预览须由用户在本机工作台开启和确认。',
          changedBlockIds: [], rejectedReasonZh: null, summary: { gateMode: working.gateMode }, submittedToQueue: false };
      }
      if (args.action === 'bind_first_last_frames') {
        const reject = (reason: string) => ({
          ok: false, applied: false, actionSummaryZh: '首尾帧未绑定', changedBlockIds: [],
          rejectedReasonZh: reason, summary: summarizeWorkspaceForModel(working, compileWorkspaceAst(working)),
          submittedToQueue: false,
        });
        const { startImagePath, endImagePath, orientation = 'landscape', frameCount = 33, fps = 16 } =
          asRecord(args.firstLastFrames);
        if (!safeFirstLastFramePath(startImagePath) || !safeFirstLastFramePath(endImagePath) ||
            (orientation !== 'landscape' && orientation !== 'portrait') ||
            typeof frameCount !== 'number' || !Number.isInteger(frameCount) ||
            frameCount < 9 || frameCount > 65 || frameCount % 4 !== 1 ||
            typeof fps !== 'number' || !Number.isFinite(fps) || fps < 1 || fps > 60) {
          return reject('请选择 input 内两张 PNG、JPEG 或 WebP；帧数须在 9–65 范围内且符合 4k+1。');
        }
        const active = getOrderedActiveChain(working).filter(b => b.kind === 'video_motion_i2v');
        const motion = active[0];
        if (active.length !== 1 || !motion) return reject('请在主链中保留一个微动效积木。');
        const next: ScratchWorkspaceAst = {
          ...working, gateMode: 'review_first', updatedAt: new Date().toISOString(),
          blocks: { ...working.blocks, [motion.id]: {
            ...motion, params: { ...motion.params, ...firstLastWeights, engineMode: 'wan_i2v',
              frameBinding: 'first_last', sourceImagePath: startImagePath, endImagePath,
              width: orientation === 'portrait' ? 720 : 1280, height: orientation === 'portrait' ? 1280 : 720,
              frameCount, fps },
          } },
        };
        const prepared = compileWorkspaceAst(next);
        if (!prepared.ok) {
          return reject(prepared.diagnostics.find(d => d.severity === 'BLOCK')?.messageZh ?? prepared.summaryZh);
        }
        throwIfAborted(exec.signal);
        const actionSummaryZh = '已绑定 Wan 2.1 首尾输入；等待审阅，不自动排队。';
        const compiled = controller.setWorkspace(next, {
          source: 'agent_tool', actionSummaryZh, changedBlockIds: [motion.id], forceReviewFirst: true,
        });
        return {
          ok: true, applied: true, actionSummaryZh, changedBlockIds: [motion.id],
          rejectedReasonZh: null, summary: summarizeWorkspaceForModel(next, compiled), submittedToQueue: false,
        };
      }
      if (args.action!==undefined && args.action!=='patch_blocks') {
        try {
          if (!controller.applyDirector) throw new Error('当前宿主未启用构图导演板。');
          const result=await controller.applyDirector(args,exec.signal);
          const {workspace,compiled,changedBlockIds,openposeAsset,alignedBoxes,cameraPromptFragment}=result;
          return {ok:true,applied:true,actionSummaryZh:'已应用构图导演板',changedBlockIds,
            rejectedReasonZh:null,summary:summarizeWorkspaceForModel(workspace,compiled),submittedToQueue:false,
            ...(openposeAsset?{openposeAsset}:{}),...(alignedBoxes?{alignedBoxes}:{}),
            ...(cameraPromptFragment?{cameraPromptFragment}:{})};
        } catch (error) {
          throwIfAborted(exec.signal);
          const current=controller.getWorkspace();
          return {ok:false,applied:false,actionSummaryZh:'构图未应用',changedBlockIds:[],
            rejectedReasonZh:String(error),summary:summarizeWorkspaceForModel(current,compileWorkspaceAst(current)),
            submittedToQueue:false};
        }
      }
      const changedIds = new Set<string>();
      const removedIds = new Set<string>();
      const preservedIds = new Set<string>();
      const actions: string[] = [];
      let presetStatus: 'newly_applied' | 'already_active' | 'not_found' | 'not_requested' =
        'not_requested';
      const preserveCustomBlocks = args.preserveCustomBlocks === true;

      // 1. Optional quick or custom style preset (preserves user's current gateMode — never silently enables auto_run)
      if (isQuickStylePresetId(args.presetId)) {
        const presetId = args.presetId as QuickStylePresetId;
        const targetTier = isHardwareTierId(args.tier)
          ? args.tier
          : QUICK_STYLE_PRESETS[presetId].defaultTier;
        const beforeSummary = summarizeWorkspaceForModel(working, compileWorkspaceAst(working));
        const cleanWsId = resolveBuiltInWorkspaceId(working.workspaceId);
        const expanded = buildPresetWorkspaceAst(presetId, {
          workspaceId: cleanWsId,
          gateMode: working.gateMode,
          tier: targetTier,
        });
        const expandedSummary = summarizeWorkspaceForModel(expanded, compileWorkspaceAst(expanded));
        const alreadySamePreset =
          working.workspaceId === cleanWsId &&
          working.title === expanded.title &&
          beforeSummary.arch === expandedSummary.arch &&
          beforeSummary.tier === expandedSummary.tier &&
          beforeSummary.positivePrompt === expandedSummary.positivePrompt &&
          beforeSummary.negativePrompt === expandedSummary.negativePrompt &&
          beforeSummary.upscaleFactor === expandedSummary.upscaleFactor &&
          JSON.stringify(beforeSummary.loraNames) === JSON.stringify(expandedSummary.loraNames);

        if (alreadySamePreset) {
          presetStatus = 'already_active';
          actions.push(`预设「${QUICK_STYLE_PRESETS[presetId].labelZh}」已处于当前激活状态（幂等无变更）`);
        } else {
          presetStatus = 'newly_applied';
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            working,
            expanded,
            preserveCustomBlocks,
          );
          working = diffed.workspace;
          for (const id of diffed.changedBlockIds) changedIds.add(id);
          for (const id of diffed.removedBlockIds) removedIds.add(id);
          for (const id of diffed.preservedBlockIds) preservedIds.add(id);
          actions.push(
            `展开预设「${QUICK_STYLE_PRESETS[presetId].labelZh}」${
              diffed.removedBlockIds.length > 0
                ? `（移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}）`
                : diffed.preservedBlockIds.length > 0
                  ? `（已保留附加积木: ${diffed.preservedBlockIds.join(', ')}）`
                  : ''
            }`,
          );
        }
      } else if (typeof args.presetId === 'string' && args.presetId.trim()) {
        const requestedPreset = args.presetId.trim();
        const customRecord = controller.presetLibrary
          ? await controller.presetLibrary.findPreset(requestedPreset)
          : null;
        throwIfAborted(exec.signal);
        if (!customRecord || !controller.presetLibrary) {
          const fallbackCompiled = compileWorkspaceAst(working);
          return {
            ok: false,
            applied: false,
            presetStatus: 'not_found',
            actionSummaryZh: `未找到预设模板「${requestedPreset}」`,
            changedBlockIds: [],
            removedBlockIds: [],
            preservedBlockIds: [],
            rejectedReasonZh: `未找到预设模板「${requestedPreset}」（可先调用 comfy_preset_manage action="list" 查看内置与自定义模板）。`,
            summary: summarizeWorkspaceForModel(working, fallbackCompiled),
            submittedToQueue: false,
          };
        }
        const beforeSummary = summarizeWorkspaceForModel(working, compileWorkspaceAst(working));
        const expanded = controller.presetLibrary.instantiateWorkspace(customRecord, {
          currentGateMode: working.gateMode,
          ...(isHardwareTierId(args.tier) ? { tierOverride: args.tier } : {}),
        });
        const expandedSummary = summarizeWorkspaceForModel(expanded, compileWorkspaceAst(expanded));
        const alreadySamePreset =
          working.blocks[working.rootHatId]?.params.presetId === customRecord.presetId &&
          beforeSummary.arch === expandedSummary.arch &&
          beforeSummary.tier === expandedSummary.tier &&
          beforeSummary.positivePrompt === expandedSummary.positivePrompt &&
          beforeSummary.negativePrompt === expandedSummary.negativePrompt &&
          beforeSummary.upscaleFactor === expandedSummary.upscaleFactor &&
          JSON.stringify(beforeSummary.loraNames) === JSON.stringify(expandedSummary.loraNames);

        if (alreadySamePreset) {
          presetStatus = 'already_active';
          actions.push(`自定义模板「${customRecord.labelZh}」已处于当前激活状态（幂等无变更）`);
        } else {
          presetStatus = 'newly_applied';
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            working,
            expanded,
            preserveCustomBlocks,
          );
          working = diffed.workspace;
          for (const id of diffed.changedBlockIds) changedIds.add(id);
          for (const id of diffed.removedBlockIds) removedIds.add(id);
          for (const id of diffed.preservedBlockIds) preservedIds.add(id);
          actions.push(
            `展开自定义模板「${customRecord.labelZh}」(${customRecord.presetId})${
              diffed.removedBlockIds.length > 0
                ? `（移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}）`
                : diffed.preservedBlockIds.length > 0
                  ? `（已保留附加积木: ${diffed.preservedBlockIds.join(', ')}）`
                  : ''
            }`,
          );
        }
      } else if (isHardwareTierId(args.tier)) {
        const beforeTier = resolveHardwareTierId(working.blocks[working.rootHatId]?.params.tier);
        working = applyHardwareTierToWorkspace(working, args.tier);
        if (beforeTier !== args.tier) {
          changedIds.add(working.rootHatId);
          if (working.blocks.latent_1) changedIds.add('latent_1');
          actions.push(`切换档位为「${HARDWARE_TIER_PRESETS[args.tier].labelZh}」`);
        } else {
          actions.push(`档位已为「${HARDWARE_TIER_PRESETS[args.tier].labelZh}」（幂等无变更）`);
        }
      }

      // 2. Optional block removals (never remove rootHatId)
      if (Array.isArray(args.removeBlockIds)) {
        const blocks: Record<string, ScratchBlockNode> = { ...working.blocks };
        for (const rawId of args.removeBlockIds) {
          if (typeof rawId !== 'string' || rawId === working.rootHatId || !blocks[rawId]) continue;
          const target = blocks[rawId]!;
          for (const node of Object.values(blocks)) {
            if (node.nextId === rawId) {
              const { nextId: _omit, ...rest } = node;
              blocks[node.id] = target.nextId ? { ...rest, nextId: target.nextId } : rest;
              changedIds.add(node.id);
            }
          }
          delete blocks[rawId];
          changedIds.add(rawId);
        }
        working = {
          ...working,
          blocks,
          detachedRootIds: working.detachedRootIds.filter((id) => Boolean(blocks[id])),
          updatedAt: new Date().toISOString(),
        };
        actions.push(`移除 ${args.removeBlockIds.length} 块积木`);
      }

      // 3. Optional LoRA addition with architecture isolation check
      if (args.addLora && typeof args.addLora === 'object' && !Array.isArray(args.addLora)) {
        const loraSpec = args.addLora as Record<string, unknown>;
        const loraName = typeof loraSpec.loraName === 'string' ? loraSpec.loraName.trim() : '';
        if (loraName) {
          const chainArch = inferWorkspaceChainArch(working);
          const loraArch: ModelArch =
            loraSpec.arch === 'flux' || loraSpec.arch === 'krea2' || loraSpec.arch === 'illustrious'
              ? loraSpec.arch
              : chainArch === 'universal'
                ? 'krea2'
                : chainArch;
          const acceptedArch: readonly ModelArch[] =
            chainArch === 'universal' ? ['krea2', 'illustrious', 'flux'] : [chainArch];
          if (!areArchitecturesCompatible(loraArch, acceptedArch, chainArch)) {
            const existingCompiled = compileWorkspaceAst(working);
            return {
              ok: false,
              applied: false,
              presetStatus,
              actionSummaryZh: '架构隔离拦截：拒绝跨架构挂载 LoRA',
              changedBlockIds: [],
              rejectedReasonZh: `架构隔离：${loraArch === 'flux' ? 'FLUX.1' : loraArch === 'illustrious' ? 'Illustrious (SDXL)' : 'Krea 2 Turbo'} LoRA 不可混入 ${chainArch === 'flux' ? 'FLUX.1' : chainArch === 'krea2' ? 'Krea 2' : 'Illustrious'} 积木链`,
              summary: summarizeWorkspaceForModel(working, existingCompiled),
              submittedToQueue: false,
            };
          }

          const chain = getOrderedActiveChain(working);
          const existingLora = chain.find((b) => b.kind === 'lora_stack_item');
          const blocks: Record<string, ScratchBlockNode> = { ...working.blocks };
          const triggers = Array.isArray(loraSpec.triggerWords)
            ? loraSpec.triggerWords.filter((t): t is string => typeof t === 'string')
            : [];

          if (existingLora && String(existingLora.params.loraName ?? '').trim() === '') {
            blocks[existingLora.id] = {
              ...existingLora,
              arch: loraArch,
              disabled: false,
              params: {
                ...existingLora.params,
                loraName,
                strengthModel:
                  typeof loraSpec.strengthModel === 'number' ? loraSpec.strengthModel : 0.8,
                strengthClip:
                  typeof loraSpec.strengthClip === 'number' ? loraSpec.strengthClip : 0.8,
                triggerWords: triggers,
                autoInjectTriggers: loraSpec.autoInjectTriggers !== false,
              },
            };
            changedIds.add(existingLora.id);
          } else {
            const anchor =
              [...chain].reverse().find((b) => b.kind === 'lora_stack_item') ??
              chain.find(
                (b) => b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
              ) ??
              blocks[working.rootHatId]!;
            const newId = generateUniqueBlockId(working, 'lora');
            const newNode: ScratchBlockNode = {
              id: newId,
              kind: 'lora_stack_item',
              category: BLOCK_CATALOG.lora_stack_item.category,
              arch: loraArch,
              params: {
                loraName,
                strengthModel:
                  typeof loraSpec.strengthModel === 'number' ? loraSpec.strengthModel : 0.8,
                strengthClip:
                  typeof loraSpec.strengthClip === 'number' ? loraSpec.strengthClip : 0.8,
                triggerWords: triggers,
                autoInjectTriggers: loraSpec.autoInjectTriggers !== false,
              },
              inputs: { model_in: anchor.id },
              ...(anchor.nextId ? { nextId: anchor.nextId } : {}),
            };
            blocks[anchor.id] = { ...anchor, nextId: newId };
            blocks[newId] = newNode;
            changedIds.add(newId);
          }
          working = { ...working, blocks, updatedAt: new Date().toISOString() };
          actions.push(`挂载 LoRA「${loraName}」`);
        }
      }

      // 4. Prompt & sampler edits
      const blocksCopy: Record<string, ScratchBlockNode> = { ...working.blocks };
      const activeChain = getOrderedActiveChain(working);
      const chainArch = inferWorkspaceChainArch(working);

      if (typeof args.positivePrompt === 'string') {
        const posNode = activeChain.find((b) => b.kind === 'prompt_positive');
        if (posNode) {
          const nextParams: Record<string, string | number | boolean | readonly string[]> = {
            ...posNode.params,
            text: args.positivePrompt,
          };
          if (chainArch === 'illustrious') {
            nextParams.tags = args.positivePrompt
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
          }
          blocksCopy[posNode.id] = { ...posNode, params: nextParams };
          changedIds.add(posNode.id);
          actions.push('更新正向提示词');
        }
      }

      if (typeof args.negativePrompt === 'string') {
        const negNode = activeChain.find((b) => b.kind === 'prompt_negative');
        if (negNode) {
          blocksCopy[negNode.id] = {
            ...negNode,
            params: { ...negNode.params, text: args.negativePrompt },
          };
          changedIds.add(negNode.id);
          actions.push('更新负向提示词');
        }
      }

      const samplerNode = activeChain.find((b) => b.kind === 'sampler_single_pass');
      if (
        samplerNode &&
        (typeof args.seed === 'number' || typeof args.steps === 'number' || typeof args.cfg === 'number')
      ) {
        const nextParams: Record<string, string | number | boolean | readonly string[]> = {
          ...samplerNode.params,
        };
        if (typeof args.seed === 'number' && Number.isFinite(args.seed)) {
          nextParams.seed = Math.max(1, Math.trunc(Math.abs(args.seed)));
          actions.push(`设定 Seed #${nextParams.seed}`);
        }
        if (typeof args.steps === 'number' && Number.isFinite(args.steps)) {
          nextParams.steps = Math.max(1, Math.min(60, Math.trunc(args.steps)));
          actions.push(`步数 ${nextParams.steps}`);
        }
        if (typeof args.cfg === 'number' && Number.isFinite(args.cfg)) {
          nextParams.cfg = args.cfg;
          actions.push(`CFG ${args.cfg}`);
        }
        blocksCopy[samplerNode.id] = { ...samplerNode, params: nextParams };
        changedIds.add(samplerNode.id);
      }

      // 4b. Optional Img2Img, ControlNet, and Face Detailer blocks
      if (args.img2img && typeof args.img2img === 'object') {
        const spec = asRecord(args.img2img);
        const imagePath = typeof spec.imagePath === 'string' ? spec.imagePath.trim() : '';
        if (imagePath) {
          const existingImg = Object.values(blocksCopy).find(
            (b) => b.kind === 'image_load_img2img' && !b.disabled,
          );
          const denoise =
            typeof spec.denoise === 'number' && Number.isFinite(spec.denoise)
              ? Math.max(0.05, Math.min(1, spec.denoise))
              : 0.62;
          const scaleToTierCanvas = spec.scaleToTierCanvas !== false;
          if (existingImg) {
            blocksCopy[existingImg.id] = {
              ...existingImg,
              params: {
                ...existingImg.params,
                imagePath,
                denoise,
                scaleToTierCanvas,
              },
            };
            changedIds.add(existingImg.id);
          } else {
            const vaeAnchor =
              activeChain.find((b) => b.kind === 'latent_canvas_size') ??
              activeChain.find((b) => b.kind === 'prompt_negative') ??
              activeChain.find((b) => b.kind === 'prompt_positive') ??
              blocksCopy[working.rootHatId]!;
            const modelLoader = activeChain.find(
              (b) => b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
            );
            const imgId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'img2img');
            blocksCopy[imgId] = {
              id: imgId,
              kind: 'image_load_img2img',
              category: 'image_io',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.image_load_img2img.defaultParams,
                imagePath,
                denoise,
                scaleToTierCanvas,
              },
              inputs: {
                ...(modelLoader ? { vae_in: modelLoader.id } : {}),
              },
              ...(vaeAnchor.nextId ? { nextId: vaeAnchor.nextId } : {}),
            };
            blocksCopy[vaeAnchor.id] = { ...vaeAnchor, nextId: imgId };
            const samp = Object.values(blocksCopy).find((b) => b.kind === 'sampler_single_pass');
            if (samp) {
              blocksCopy[samp.id] = {
                ...samp,
                inputs: { ...samp.inputs, latent_in: imgId },
              };
            }
            changedIds.add(imgId);
          }
          actions.push(`挂载图生图底图「${imagePath}」(denoise=${denoise})`);
        }
      }

      if (args.controlnet && typeof args.controlnet === 'object') {
        const spec = asRecord(args.controlnet);
        const imagePath = typeof spec.imagePath === 'string' ? spec.imagePath.trim() : '';
        if (imagePath) {
          const existingCn = Object.values(blocksCopy).find(
            (b) => b.kind === 'controlnet_guidance' && !b.disabled,
          );
          const defaultCnModel =
            chainArch === 'krea2'
              ? 'flux-krea-union-controlnet-fp8.safetensors'
              : 'controlnet-union-sdxl-promax.safetensors';
          const cnModel =
            typeof spec.controlNetName === 'string' && spec.controlNetName.trim()
              ? spec.controlNetName.trim()
              : defaultCnModel;
          const preprocessor =
            typeof spec.preprocessor === 'string' ? spec.preprocessor : 'canny_native';
          const strength =
            typeof spec.strength === 'number' && Number.isFinite(spec.strength)
              ? spec.strength
              : 0.85;
          const startPercent =
            typeof spec.startPercent === 'number' && Number.isFinite(spec.startPercent)
              ? spec.startPercent
              : 0.0;
          const endPercent =
            typeof spec.endPercent === 'number' && Number.isFinite(spec.endPercent)
              ? spec.endPercent
              : 0.85;

          if (existingCn) {
            blocksCopy[existingCn.id] = {
              ...existingCn,
              params: {
                ...existingCn.params,
                imagePath,
                controlNetName: cnModel,
                preprocessor,
                strength,
                startPercent,
                endPercent,
              },
            };
            changedIds.add(existingCn.id);
          } else {
            const posNode =
              Object.values(blocksCopy).find((b) => b.kind === 'prompt_positive' && !b.disabled) ??
              blocksCopy[working.rootHatId]!;
            const cnId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'controlnet');
            blocksCopy[cnId] = {
              id: cnId,
              kind: 'controlnet_guidance',
              category: 'conditioning',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.controlnet_guidance.defaultParams,
                imagePath,
                controlNetName: cnModel,
                preprocessor,
                strength,
                startPercent,
                endPercent,
              },
              inputs: {
                positive_in: posNode.id,
              },
              ...(posNode.nextId ? { nextId: posNode.nextId } : {}),
            };
            blocksCopy[posNode.id] = { ...posNode, nextId: cnId };
            const samp = Object.values(blocksCopy).find((b) => b.kind === 'sampler_single_pass');
            if (samp) {
              blocksCopy[samp.id] = {
                ...samp,
                inputs: { ...samp.inputs, positive_in: cnId },
              };
            }
            changedIds.add(cnId);
          }
          actions.push(`挂载 ControlNet 控图（${preprocessor}, 强度 ${strength}）`);
        }
      }

      if (args.faceDetailer && typeof args.faceDetailer === 'object') {
        const spec = asRecord(args.faceDetailer);
        const engineMode =
          typeof spec.engineMode === 'string' ? spec.engineMode : 'zero_sampler_enhance';
        const focusPreset =
          typeof spec.focusPreset === 'string' ? spec.focusPreset : 'portrait_upper_center';
        const denoise =
          typeof spec.denoise === 'number' && Number.isFinite(spec.denoise) ? spec.denoise : 0.35;
        const featherPx =
          typeof spec.featherPx === 'number' && Number.isFinite(spec.featherPx)
            ? Math.trunc(spec.featherPx)
            : 24;
        const existingDet = Object.values(blocksCopy).find(
          (b) => b.kind === 'detailer_face_refine' && !b.disabled,
        );
        if (existingDet) {
          blocksCopy[existingDet.id] = {
            ...existingDet,
            params: {
              ...existingDet.params,
              engineMode,
              focusPreset,
              denoise,
              featherPx,
            },
          };
          changedIds.add(existingDet.id);
        } else {
          const vaeNode = Object.values(blocksCopy).find(
            (b) => b.kind === 'vae_unified_codec' && !b.disabled,
          );
          if (vaeNode) {
            const detId = generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'detailer');
            const prevNextId = vaeNode.nextId;
            blocksCopy[detId] = {
              id: detId,
              kind: 'detailer_face_refine',
              category: 'image_io',
              arch: 'universal',
              params: {
                ...BLOCK_CATALOG.detailer_face_refine.defaultParams,
                engineMode,
                focusPreset,
                denoise,
                featherPx,
                upscaleModelName:
                  chainArch === 'illustrious'
                    ? '4x-AnimeSharp.safetensors'
                    : '4x-UltraSharp.safetensors',
              },
              inputs: {
                image_in: vaeNode.id,
              },
              ...(prevNextId ? { nextId: prevNextId } : {}),
            };
            blocksCopy[vaeNode.id] = { ...vaeNode, nextId: detId };
            if (prevNextId && blocksCopy[prevNextId]) {
              const downstream = blocksCopy[prevNextId]!;
              blocksCopy[prevNextId] = {
                ...downstream,
                inputs: { ...downstream.inputs, image_in: detId },
              };
            }
            changedIds.add(detId);
          }
        }
        actions.push(`启用面部与焦点精修（${engineMode}）`);
      }

      if (args.pixelUpscale && typeof args.pixelUpscale === 'object') {
        const spec = asRecord(args.pixelUpscale);
        const enabled = spec.enabled !== false;
        const existingUpscale = Object.values(blocksCopy).find(
          (b) => b.kind === 'image_pixel_upscale',
        );
        if (!enabled) {
          if (existingUpscale) {
            const upstream = Object.values(blocksCopy).find(
              (b) => b.nextId === existingUpscale.id,
            );
            if (upstream) {
              const { nextId: _omit, ...rest } = upstream;
              blocksCopy[upstream.id] = existingUpscale.nextId
                ? { ...rest, nextId: existingUpscale.nextId }
                : rest;
              if (existingUpscale.nextId && blocksCopy[existingUpscale.nextId]) {
                const down = blocksCopy[existingUpscale.nextId]!;
                blocksCopy[down.id] = {
                  ...down,
                  inputs: { ...down.inputs, image_in: upstream.id },
                };
              }
            }
            delete blocksCopy[existingUpscale.id];
            removedIds.add(existingUpscale.id);
            changedIds.add(upstream?.id ?? working.rootHatId);
            actions.push('移除后期纯像素放大积木');
          }
        } else {
          const scaleBy =
            typeof spec.scaleBy === 'number' && Number.isFinite(spec.scaleBy)
              ? Math.max(1.1, Math.min(4, spec.scaleBy))
              : 1.5;
          const upscaleMethod =
            typeof spec.upscaleMethod === 'string' ? spec.upscaleMethod : 'lanczos';
          if (existingUpscale) {
            blocksCopy[existingUpscale.id] = {
              ...existingUpscale,
              disabled: false,
              params: {
                ...existingUpscale.params,
                upscaleFactor: scaleBy,
                scaleBy,
                upscaleMethod,
              },
            };
            changedIds.add(existingUpscale.id);
          } else {
            const saveNode = Object.values(blocksCopy).find(
              (b) => b.kind === 'image_output_stage',
            );
            const anchorNode = saveNode
              ? Object.values(blocksCopy).find((b) => b.nextId === saveNode.id)
              : Object.values(blocksCopy).find((b) => b.kind === 'vae_unified_codec');
            if (anchorNode) {
              const upId = blocksCopy.upscale_tier_auto
                ? generateUniqueBlockId({ ...working, blocks: blocksCopy }, 'upscale')
                : 'upscale_tier_auto';
              const prevNextId = anchorNode.nextId;
              blocksCopy[upId] = {
                id: upId,
                kind: 'image_pixel_upscale',
                category: 'image_io',
                arch: 'universal',
                params: {
                  ...BLOCK_CATALOG.image_pixel_upscale.defaultParams,
                  upscaleFactor: scaleBy,
                  scaleBy,
                  upscaleMethod,
                },
                inputs: {
                  image_in: anchorNode.id,
                },
                ...(prevNextId ? { nextId: prevNextId } : {}),
              };
              blocksCopy[anchorNode.id] = { ...anchorNode, nextId: upId };
              if (prevNextId && blocksCopy[prevNextId]) {
                const downstream = blocksCopy[prevNextId]!;
                blocksCopy[prevNextId] = {
                  ...downstream,
                  inputs: { ...downstream.inputs, image_in: upId },
                };
              }
              changedIds.add(upId);
            }
          }
          actions.push(`启用后期纯像素放大（${scaleBy}x，零第二 KSampler）`);
        }
      }

      working = { ...working, blocks: blocksCopy, updatedAt: new Date().toISOString() };

      // 5. Optional automatic redline repair
      let preCompiled = compileWorkspaceAst(working);
      if (args.autoFixGuardrails === true && !preCompiled.ok) {
        const fixed = autoFixDiagnosticsOnAst(working, preCompiled);
        working = fixed.ast;
        for (const id of fixed.changedIds) changedIds.add(id);
        actions.push('自动修复硬件安全红线');
        preCompiled = compileWorkspaceAst(working);
      }

      const actionSummaryZh =
        typeof args.noteZh === 'string' && args.noteZh.trim()
          ? args.noteZh.trim()
          : actions.length > 0
            ? actions.join(' · ')
            : '更新积木画布状态';

      const compiled = controller.setWorkspace(working, {
        source: 'agent_tool',
        changedBlockIds: [...changedIds],
        actionSummaryZh,
      });

      return {
        ok: true,
        applied: true,
        presetStatus,
        actionSummaryZh,
        changedBlockIds: [...changedIds],
        removedBlockIds: [...removedIds],
        preservedBlockIds: [...preservedIds],
        rejectedReasonZh: null,
        summary: summarizeWorkspaceForModel(working, compiled),
        submittedToQueue: false,
      };
    },
  };

  return { workspaceGetTool, workspacePatchTool };
}
