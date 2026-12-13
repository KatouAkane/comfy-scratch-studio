import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import type {
  LoraLocalScanStats,
  LoraRemoteSearchStatus,
  ModelArch,
  ProxyProbeStatus,
  TrainingApprovalTicket,
  TrainingTargetMode,
} from '../../shared/index.js';
import {
  buildAiToolkitYamlConfig,
  estimateCloudTrainingCost,
  evaluateLocalHardwareRiskPrecheck,
} from '../trainer-hub.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
  resolveEffectiveSharedDirForTools,
} from './common.js';

export function createLoraTrainingTools(controller: HostToolsController) {
  const loraSearchTool: ToolDefinition = {
    name: 'comfy_lora_search',
    description:
      'Use mode inspect_local and optional loraFilename for offline trigger words and compatibility. Search local ComfyUI-Shared LoRAs and probe domestic/overseas LoRA sources with proxy preflight notice. Pushes candidates for manual UI confirmation; NEVER performs silent downloads. For new or niche characters beyond the base model training cutoff (~2024), use comfy_lora_search with character aliases or trending to find a .safetensors LoRA for user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['search', 'trending','inspect_local'] },
        loraFilename:{type:'string'},
        category: { type: 'string', enum: ['character', 'style', 'all'] },
        query: {
          type: 'string',
          description: 'Style, character, or LoRA keyword.',
        },
        arch: {
          type: 'string',
          enum: ['krea2', 'illustrious', 'flux', 'universal'],
          description: 'Target base architecture filter.',
        },
        domesticOnly: {
          type: 'boolean',
          description: 'Restrict remote search to domestic sources (ModelScope / LiblibAI).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          query: { type: 'string' },
          arch: { type: 'string' },
          domesticOnly: { type: 'boolean' },
          backendMode: { type: 'string' },
          remoteStatus: { type: 'string' },
          searchedSources: { type: 'array', items: { type: 'string' } },
          sourceErrors: { type: 'array', items: { type: 'object' } },
          localScan: { type: 'object' },
          localInspectItems:{type:'array',items:{type:'object'}},
          localMatches: { type: 'array', items: { type: 'string' } },
          candidateCount: { type: 'integer' },
          candidates: { type: 'array', items: { type: 'object' } },
          proxyProbe: { type: 'object' },
          confirmationRequired: { type: 'boolean' },
          downloadAuthorized: { type: 'boolean' },
          allowedExtension: { type: 'string' },
          messageZh: { type: 'string' },
        },
        required: [
          'ok',
          'query',
          'arch',
          'domesticOnly',
          'searchedSources',
          'localMatches',
          'candidateCount',
          'candidates',
          'proxyProbe',
          'confirmationRequired',
          'downloadAuthorized',
          'allowedExtension',
          'messageZh',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const matches = Array.isArray(value.localMatches) ? (value.localMatches as string[]) : [];
        const cands = Array.isArray(value.candidates)
          ? (value.candidates as Array<Record<string, unknown>>)
          : [];
        const localScan = asRecord(value.localScan);
        const sourceErrors = Array.isArray(value.sourceErrors)
          ? (value.sourceErrors as Array<Record<string, unknown>>)
          : [];
        const searchedSources = Array.isArray(value.searchedSources)
          ? (value.searchedSources as string[])
          : [];
        const remoteStatus = String(value.remoteStatus ?? (cands.length > 0 ? 'OK' : 'NO_MATCH'));
        const backendMode = String(value.backendMode ?? 'unknown');

        const topLines = cands.slice(0, 5).map((c) => {
          const triggers = Array.isArray(c.triggerWords)
            ? (c.triggerWords as string[]).slice(0, 3).join(', ')
            : '';
          const sizeMb =
            typeof c.sizeBytes === 'number' && c.sizeBytes > 0
              ? `${(c.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
              : '未知体积';
          return `- [${String(c.source ?? '')}] ${sanitizeAngleBracketsForToolText(String(c.title ?? ''))} (${String(c.baseModelLabel ?? c.arch ?? '')}, ${sizeMb}${triggers ? `, 触发词: ${sanitizeAngleBracketsForToolText(triggers)}` : ''})${c.incompatibleBase === true ? ' [底座不兼容警告]' : ''}`;
        });

        const localScanMeta =
          typeof localScan.sharedDir === 'string' && localScan.sharedDir
            ? ` [dir=${localScan.sharedDir}, dirExists=${String(localScan.directoryExists === true)}, lorasDirExists=${String(localScan.lorasDirExists === true)}, totalFiles=${String(localScan.totalSafetensorsFiles ?? 0)}]`
            : '';

        const lines = [
          `LoRA Search "${sanitizeAngleBracketsForToolText(String(value.query ?? ''))}" (arch=${String(value.arch ?? 'universal')}, domesticOnly=${String(value.domesticOnly === true)}, backendMode=${backendMode}, remoteStatus=${remoteStatus})`,
          `Local .safetensors matches: ${matches.length > 0 ? matches.join(', ') : '(none)'}${localScanMeta}`,
          `Remote .safetensors candidates pushed to UI drawer: ${cands.length} [status=${remoteStatus}, searchedSources=${searchedSources.length > 0 ? searchedSources.join(',') : 'none'}]`,
          ...topLines,
        ];
        if (sourceErrors.length > 0) {
          lines.push(
            `Source Transport Errors: ${sourceErrors
              .map((e) => `[${String(e.source ?? '')}] ${sanitizeAngleBracketsForToolText(String(e.message ?? ''))}`)
              .join('; ')}`,
          );
        }
        lines.push(sanitizeAngleBracketsForToolText(String(value.messageZh ?? '')));

        return [
          {
            type: 'text',
            text: lines.join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const probe = asRecord(value.proxyProbe);
        return {
          toolKind: 'lora_search',
          query: value.query ?? '',
          arch: value.arch ?? 'universal',
          domesticOnly: value.domesticOnly === true,
          localMatchCount: Array.isArray(value.localMatches) ? value.localMatches.length : 0,
          candidateCount: typeof value.candidateCount === 'number' ? value.candidateCount : 0,
          requiresProxyNotice: probe.requiresProxyNotice === true,
          proxyNoticeZh: typeof probe.noticeZh === 'string' ? probe.noticeZh : '',
          confirmationRequired: true,
          downloadAuthorized: false,
          messageZh: value.messageZh ?? '',
        };
      },
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const arch: ModelArch =
        args.arch === 'flux' || args.arch === 'krea2' || args.arch === 'illustrious' ? args.arch : 'universal';
      const domesticOnly = args.domesticOnly === true;

      if(args.mode==='inspect_local'){
        if(!controller.loraHub) throw Error('LoRA Hub unavailable');
        const active=args.arch?arch:inferWorkspaceChainArch(controller.getWorkspace());
        const items=await controller.loraHub.inspectLocal(active,query,String(args.loraFilename??''),exec.signal);
        return {ok:true,query,arch:active,domesticOnly,searchedSources:[],localMatches:items.map(i=>i.filename),
          candidateCount:0,candidates:[],proxyProbe:{},confirmationRequired:true,downloadAuthorized:false,
          allowedExtension:'.safetensors',localInspectItems:items,messageZh:'仅本地自省，未联网'};
      }
      if (controller.loraHub) {
        if (args.mode === 'trending' || !query) {
          const category = args.category === 'character' || args.category === 'style' ? args.category : 'all';
          const feed = await controller.loraHub.getTrendingFeed({ arch, domesticOnly, category, signal: exec.signal });
          throwIfAborted(exec.signal);
          const proxyProbe = { requiresProxyNotice: feed.proxyRequiredNotice, probedAt: feed.cachedAt,
            domesticReachable: feed.searchedSources.some(s => s === 'modelscope' || s === 'liblib'),
            overseasReachable: feed.searchedSources.some(s => s === 'civitai' || s === 'huggingface'),
            domesticOnlyFallbackAvailable: true,
            ...(feed.proxyRequiredNotice ? { noticeZh: '连接 Civitai / HuggingFace 需要开启代理：可在插件设置填写 proxyUrl，或改用仅国内源（ModelScope / LiblibAI）。' } : {}) };
          const payload = { ...feed, query, domesticOnly, proxyProbe, origin: 'agent_tool',
            searchedAt: feed.cachedAt, localMatches: [],
            sourceErrors: Object.entries(feed.sourceErrors).map(([source, message]) => ({ source, message })) };
          controller.broadcastSse('lora_candidates', payload);
          return { ...payload, ok: true, candidates: controller.loraHub.sanitizeCandidatesForAgent(feed.candidates),
            candidateCount: feed.candidates.length, confirmationRequired: true, downloadAuthorized: false,
            allowedExtension: '.safetensors', messageZh: '热门榜单已查询，下载需用户确认。' };
        }
        const searchResult = await controller.loraHub.search({
          query,
          arch,
          domesticOnly,
          origin: 'agent_tool',
          signal: exec.signal,
        });
        throwIfAborted(exec.signal);

        // Push full cards WITH cryptographic UI confirmation tokens strictly over authenticated SSE
        controller.broadcastSse('lora_candidates', searchResult);

        // Strip confirmationToken before returning to LLM — Agent Tool has ZERO download authority
        const sanitizedCandidates = controller.loraHub.sanitizeCandidatesForAgent(
          searchResult.candidates,
        );
        const remoteStatus: LoraRemoteSearchStatus =
          searchResult.remoteStatus ??
          (sanitizedCandidates.length > 0
            ? 'OK'
            : searchResult.searchedSources.length === 0
              ? 'UNREACHABLE'
              : 'NO_MATCH');
        const backendMode =
          searchResult.backendMode ??
          (controller.settings.simulatorMode === 'rx9070xt_twin'
            ? 'rx9070xt_twin'
            : 'real_comfyui');
        const errBrief = searchResult.sourceErrors
          .map((e) => `${e.source}: ${e.message}`)
          .join('; ');

        let messageZh: string;
        if (remoteStatus === 'UNREACHABLE') {
          messageZh = `远程 LoRA 源连接阻断 (UNREACHABLE)：所有目标检索源网络/TLS 探测失败（${errBrief || 'transport_error'}），当前 0 条在线候选属于网络传输故障而非库内无匹配！本地扫描目录 ${searchResult.localScan?.sharedDir ?? controller.settings.comfySharedDir}（目录存在=${String(searchResult.localScan?.directoryExists === true)}，匹配 ${searchResult.localMatches.length} 个）。`;
        } else if (remoteStatus === 'PARTIAL_ERROR') {
          messageZh = `部分远程源异常 (PARTIAL_ERROR: ${errBrief})；本地匹配 ${searchResult.localMatches.length} 个、可用远程源推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端抽屉，需人工确认封面后才下载。`;
        } else if (searchResult.proxyProbe.requiresProxyNotice) {
          messageZh = `本地匹配 ${searchResult.localMatches.length} 个（目录存在=${String(searchResult.localScan?.directoryExists === true)}）、国内源推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端确认抽屉（状态=${remoteStatus}）；海外源需开启代理或一键切换仅搜国内源，严禁静默下载。`;
        } else {
          messageZh = `本地匹配 ${searchResult.localMatches.length} 个（目录存在=${String(searchResult.localScan?.directoryExists === true)}）、远程推送 ${sanitizedCandidates.length} 个 .safetensors 候选至前端抽屉（状态=${remoteStatus}）；请用户在 UI 核对封面、底座与触发词后手动确认下载。`;
        }

        return {
          ok: true,
          query,
          arch,
          domesticOnly,
          backendMode,
          remoteStatus,
          searchedSources: [...searchResult.searchedSources],
          sourceErrors: [...searchResult.sourceErrors],
          localScan: searchResult.localScan ?? {
            sharedDir: controller.settings.comfySharedDir,
            lorasDir: `${controller.settings.comfySharedDir}\\models\\loras`,
            directoryExists: false,
            lorasDirExists: false,
            totalSafetensorsFiles: searchResult.localMatches.length,
            matchedCount: searchResult.localMatches.length,
          },
          localMatches: [...searchResult.localMatches],
          candidateCount: sanitizedCandidates.length,
          candidates: sanitizedCandidates,
          proxyProbe: searchResult.proxyProbe,
          confirmationRequired: true,
          downloadAuthorized: false,
          allowedExtension: '.safetensors',
          messageZh,
        };
      }

      const sharedDir = await resolveEffectiveSharedDirForTools(controller);
      const warm =
        controller.processManager.state === 'ready_idle' ||
        controller.processManager.state === 'executing';
      const catalog = await controller.comfyClient.discoverModels(sharedDir, {
        queryObjectInfo: warm,
      });
      throwIfAborted(exec.signal);

      const safetensorsOnly = catalog.loras.filter((name) =>
        name.toLowerCase().endsWith('.safetensors'),
      );
      const needle = query.toLowerCase();
      const localMatches = safetensorsOnly.filter((name) => {
        const lower = name.toLowerCase();
        if (arch !== 'universal' && !lower.includes(arch) && (lower.includes('flux') || lower.includes('krea2') || lower.includes('illustrious'))) {
          return false;
        }
        return !needle || lower.includes(needle);
      });
      const fallbackLocalScan: LoraLocalScanStats = {
        sharedDir: catalog.sharedRoot,
        lorasDir: `${catalog.sharedRoot}\\models\\loras`,
        directoryExists: catalog.directoryExists,
        lorasDirExists: catalog.directoryExists,
        totalSafetensorsFiles: safetensorsOnly.length,
        matchedCount: localMatches.length,
      };
      const backendMode: 'rx9070xt_twin' | 'real_comfyui' =
        controller.settings.simulatorMode === 'rx9070xt_twin' ? 'rx9070xt_twin' : 'real_comfyui';

      const hasProxy = controller.settings.proxyUrl.trim().length > 0;
      const requiresProxyNotice = !domesticOnly && !hasProxy;
      const proxyProbe: ProxyProbeStatus = {
        probedAt: new Date().toISOString(),
        domesticReachable: true,
        overseasReachable: hasProxy,
        requiresProxyNotice,
        domesticOnlyFallbackAvailable: true,
        ...(requiresProxyNotice
          ? {
              noticeZh:
                '连接 Civitai / HuggingFace 需要开启代理（可在插件设置填入 proxyUrl），或一键切换「仅搜国内源（ModelScope / LiblibAI）」。',
            }
          : {}),
      };

      controller.broadcastSse('lora_candidates', {
        query,
        arch,
        domesticOnly,
        searchedSources: [],
        localMatches,
        candidates: [],
        proxyProbe,
        sourceErrors: [],
        searchedAt: new Date().toISOString(),
        origin: 'agent_tool',
      });

      return {
        ok: true,
        query,
        arch,
        domesticOnly,
        backendMode,
        remoteStatus: 'NO_MATCH',
        searchedSources: [],
        sourceErrors: [],
        localScan: fallbackLocalScan,
        localMatches,
        candidateCount: 0,
        candidates: [],
        proxyProbe,
        confirmationRequired: true,
        downloadAuthorized: false,
        allowedExtension: '.safetensors',
        messageZh: requiresProxyNotice
          ? `本地匹配 ${localMatches.length} 个 .safetensors LoRA（目录存在=${String(catalog.directoryExists)}）；检索海外源前需开启代理或切换国内源，且线上下载始终强制封面人工确认。`
          : `本地匹配 ${localMatches.length} 个 .safetensors LoRA（目录存在=${String(catalog.directoryExists)}）；候选结果已同步前端抽屉，线上下载始终需用户点击封面确认。`,
      };
    },
  };

  const trainPrepareTool: ToolDefinition = {
    name: 'comfy_train_prepare',
    description:
      'Use export_colab_bundle with sessionId after human grid confirmation for offline ZIP. Prepare a cloud-first ai-toolkit LoRA training draft, itemized cloud cost estimate, RX 9070 XT 15.92GB VRAM + 8.7GB pagefile risk precheck, and push to the manual curation/approval drawer. NEVER starts training silently (even in auto_run mode).',
    parameters: {
      type: 'object',
      properties: {
        action:{type:'string',enum:['prepare_draft','export_colab_bundle']}, sessionId:{type:'string'},
        baseArch: {
          type: 'string',
          enum: ['krea2', 'illustrious', 'flux'],
          description: 'Target training architecture.',
        },
        triggerWord: {
          type: 'string',
          description: 'Unique LoRA trigger token.',
        },
        approvedImageCount: {
          type: 'integer',
          description: 'Target number of curated dataset images (recommended 20~40).',
        },
        targetMode: {
          type: 'string',
          enum: ['cloud_ai_toolkit', 'local_rocm_reserved'],
          description: 'Defaults to cloud_ai_toolkit.',
        },
        cloudProviderId: {
          type: 'string',
          enum: ['runpod', 'autodl', 'modal', 'custom_worker'],
          description: 'Cloud ai-toolkit GPU provider (defaults to runpod).',
        },
        steps: {
          type: 'integer',
          description: 'Training steps (e.g. 1200 for Krea 2, 1600 for Illustrious).',
        },
        loraRank: {
          type: 'integer',
          description: 'LoRA rank (e.g. 16 or 32).',
        },
        datasetDir: {
          type: 'string',
          description: 'Optional dataset directory hint.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          bundle:{type:'object'},
          started: { type: 'boolean' },
          requiresManualApproval: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          sessionId: { type: 'string' },
          ticket: { type: 'object' },
          aiToolkitYaml: { type: 'string' },
          messageZh: { type: 'string' },
        },
        required: ['ok', 'started', 'requiresManualApproval', 'ticket', 'aiToolkitYaml', 'messageZh'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const ticket = asRecord(value.ticket);
        return [
          {
            type: 'text',
            text: [
              `Training Draft Prepared (requiresManualApproval=true, autoRunExemptBlocked=true, started=false)`,
              `Session: ${String(value.sessionId ?? '')} | Ticket: ${String(ticket.ticketId ?? '')} | Arch: ${String(ticket.baseArch ?? '')} | Mode: ${String(ticket.targetMode ?? '')}`,
              String(value.messageZh ?? ''),
            ].join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const ticket = asRecord(value.ticket);
        const cost = asRecord(ticket.cloudCostEstimate);
        const localRisk = asRecord(ticket.localRiskPrecheck);
        return {
          toolKind: 'train_prepare',
          sessionId: value.sessionId ?? '',
          ticketId: ticket.ticketId ?? '',
          baseArch: ticket.baseArch ?? 'krea2',
          triggerWord: ticket.triggerWord ?? '',
          targetMode: ticket.targetMode ?? 'cloud_ai_toolkit',
          providerName: cost.providerName ?? '',
          approvedImageCount: ticket.approvedImageCount ?? 24,
          estimatedMinutes: ticket.estimatedMinutes ?? 25,
          estimatedAmount: cost.estimatedAmount ?? 0,
          currency: cost.currency ?? 'USD',
          highOomRisk: localRisk.highOomRisk === true,
          requiresManualApproval: true,
          autoRunExemptBlocked: true,
          started: false,
          messageZh: value.messageZh ?? '',
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      if(args.action==='export_colab_bundle'){
        if(!controller.trainerHub)throw Error('Trainer unavailable');
        const sessionId=String(args.sessionId??'');
        const bundle=await controller.trainerHub.exportColabBundle(sessionId,exec.signal);
        return {ok:true,sessionId,bundle,started:false,requiresManualApproval:true,ticket:{sessionId},aiToolkitYaml:bundle.aiToolkitYaml,messageZh:'已导出 '+bundle.localPath};
      }
      if(!args.baseArch||!String(args.triggerWord??'').trim())throw Error('需要底座和触发词');
      const baseArch: Exclude<ModelArch, 'universal'> =
        args.baseArch === 'flux' ? 'flux' : args.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
      const triggerWord =
        typeof args.triggerWord === 'string' && args.triggerWord.trim()
          ? args.triggerWord.trim()
          : 'custom_style';
      const targetMode: TrainingTargetMode =
        args.targetMode === 'local_rocm_reserved' ? 'local_rocm_reserved' : 'cloud_ai_toolkit';
      const cloudProviderId =
        args.cloudProviderId === 'autodl' ||
        args.cloudProviderId === 'modal' ||
        args.cloudProviderId === 'custom_worker'
          ? args.cloudProviderId
          : 'runpod';
      const approvedImageCount =
        typeof args.approvedImageCount === 'number' && Number.isFinite(args.approvedImageCount)
          ? Math.max(1, Math.trunc(args.approvedImageCount))
          : 24;
      const steps =
        typeof args.steps === 'number' && Number.isFinite(args.steps)
          ? Math.max(100, Math.min(10_000, Math.trunc(args.steps)))
          : baseArch !== 'illustrious'
            ? 1200
            : 1600;
      const loraRank =
        typeof args.loraRank === 'number' && Number.isFinite(args.loraRank)
          ? Math.max(4, Math.min(128, Math.trunc(args.loraRank)))
          : 16;
      const datasetDir =
        typeof args.datasetDir === 'string' && args.datasetDir.trim()
          ? args.datasetDir.trim()
          : undefined;

      if (controller.trainerHub) {
        const prepared = controller.trainerHub.prepareDraftFromTool({
          baseArch,
          triggerWord,
          approvedImageCount,
          targetMode,
          cloudProviderId,
          steps,
          loraRank,
          ...(datasetDir ? { datasetDir } : {}),
        });
        return {
          ok: true,
          started: false,
          requiresManualApproval: true,
          autoRunExemptBlocked: true,
          sessionId: prepared.session.sessionId,
          ticket: prepared.redactedTicket,
          aiToolkitYaml: prepared.aiToolkitYaml,
          messageZh: prepared.messageZh,
        };
      }

      // Fallback when minimal tests invoke tools without wiring TrainerHub
      const { estimatedMinutes, cloudCostEstimate } = estimateCloudTrainingCost({
        baseArch,
        providerId: cloudProviderId,
        approvedImageCount,
        steps,
        loraRank,
      });
      const localRiskPrecheck = evaluateLocalHardwareRiskPrecheck({
        baseArch,
        loraRank,
      });
      const ticket: TrainingApprovalTicket = {
        ticketId: `train-${Date.now().toString(36)}`,
        triggerWord,
        targetMode,
        baseArch,
        approvedImageCount,
        steps,
        loraRank,
        estimatedMinutes,
        cloudCostEstimate,
        localRiskPrecheck,
        requiresManualApproval: true,
        autoRunExemptBlocked: true,
      };
      const aiToolkitYaml = buildAiToolkitYamlConfig({
        baseArch,
        triggerWord,
        datasetDir: datasetDir ?? `${controller.settings.comfySharedDir}\\datasets\\${triggerWord}`,
        steps,
        loraRank,
        learningRate: baseArch !== 'illustrious' ? 0.0001 : 0.00015,
        providerId: cloudProviderId,
      });

      controller.broadcastSse('training_status', {
        status: 'awaiting_manual_approval',
        ticket,
        aiToolkitYaml,
      });

      return {
        ok: true,
        started: false,
        requiresManualApproval: true,
        autoRunExemptBlocked: true,
        sessionId: '',
        ticket,
        aiToolkitYaml,
        messageZh: `已生成 ${baseArch === 'flux' ? 'FLUX.1' : baseArch !== 'illustrious' ? 'Krea 2' : 'Illustrious'} 云端 ai-toolkit 训练审批单（预计 ${estimatedMinutes} 分钟 / ${cloudCostEstimate.currency === 'CNY' ? `¥${cloudCostEstimate.estimatedAmount}` : `${cloudCostEstimate.estimatedAmount}`}），未自动启动，需用户在图集网格确认并点击审批。`,
      };
    },
  };

  return { loraSearchTool, trainPrepareTool };
}

import { inferWorkspaceChainArch } from '../../shared/index.js';
