import type { ContentBlock, ToolDefinition } from '../../dsh-ambient.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
} from './common.js';

export function createEnvironmentTools(controller: HostToolsController) {
  const envSetupTool: ToolDefinition = {
    name: 'comfy_env_setup',
    description:
      '导出云算力启动包、申请远程连接或释放实例。体检本机显卡/磁盘与已有 ComfyUI 整合包（秋叶绘世包/便携版/Desktop/Stability Matrix），或按显卡与画风生成本地一键自适应部署/精选底座补装待确认单（严禁静默下载，生成的确认单推送至工作台抽屉由人工点击确认后才启动）。',
    parameters: {
      type: 'object',
      additionalProperties:false,
      properties: {
        cloudProvider:{type:'string',enum:['autodl_linux','colab_free_15g','colab_drive_pro']},
        remoteBaseUrl:{type:'string'},shutdownCloudInstance:{type:'boolean'},
        action: {
          type: 'string',
          enum: [
            'inspect','export_cloud_comfy_bundle','connect_remote_comfy','teardown_remote_comfy',
            'scan_existing',
            'prepare_bootstrap',
            'import_local_weight',
            'list_custom_nodes',
            'prepare_custom_nodes',
          ],
          description:
            'inspect=读取全景硬件/盘符/模型与扩展节点体检；scan_existing=扫描本机可用整合包；prepare_bootstrap=生成待确认的部署/底座下载单；list_custom_nodes=查看四大白名单扩展节点安装状态；prepare_custom_nodes=生成受控扩展节点安装确认单。',
        },
        localReleaseZipPath: { type: 'string' },
        sourceFilePath: { type: 'string', description: '导入已下载权重的本地绝对路径，另需 artifactKey 或 packId 与 filename。' },
        artifactKey: { type: 'string' },
        packId: { type: 'string' },
        filename: { type: 'string' },
        customScanDir: {
          type: 'string',
          description: '可选：指定要识别的整合包根目录路径（scan_existing 时使用）。',
        },
        mode: {
          type: 'string',
          enum: ['full_engine_and_models', 'models_only'],
          description:
            'prepare_bootstrap 模式：full_engine_and_models=从零部署 Python3.12+PyTorch+ComfyUI+底座；models_only=为当前环境单独补装精选底座包。',
        },
        targetRootDir: {
          type: 'string',
          description: '可选：指定部署目标目录路径。',
        },
        stylePreference: {
          type: 'string',
          enum: ['recommended', 'anime', 'photoreal', 'oriental', 'fast', 'multimodal'],
          description: '可选：当未显式传 selectedPacks 时，按用户画风偏好自动挑选适配本机显卡的精选底座包。',
        },
        selectedPacks: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选：精选底座包 ID 列表（如 illustrious_xl_v20, noobai_xl_v11, animagine_xl_40, juggernaut_xl_v11, realvis_xl_v50, helloworld_xl_70, dreamshaper_xl_lightning, krea2_turbo_nvfp4, krea2_turbo_fp8, qwen_image_fp8, controlnet_union_sdxl_promax, controlnet_union_krea_flux_fp8, essential_upscale_vae_kit）。',
        },
        selectedCustomNodes: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选：prepare_custom_nodes 时勾选的白名单扩展节点包 ID 列表（comfyui_controlnet_aux, comfyui_gguf, comfyui_kjnodes, comfyui_impact_pack, comfyui_ipadapter_plus）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      const act = typeof a.action === 'string' ? a.action.trim() : 'inspect';
      return act === 'inspect' || act === 'scan_existing' || act === 'list_custom_nodes';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          curatedPacks: { type: 'array', items: { type: 'object' } },
          action: { type: 'string' },
          summaryZh: { type: 'string' },
          started: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          cloudBundle:{type:'object'},remoteCompute:{type:'object'},pendingRemoteConnection:{type:'object'},
          report: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
          discoveredDistros: {
            type: 'array',
            items: { type: 'object' },
          },
          recommendedPacks: {
            type: 'array',
            items: { type: 'object' },
          },
          pendingBootstrapJob: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
          customNodes: {
            type: 'array',
            items: { type: 'object' },
          },
          pendingCustomNodeJob: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
        },
        required: [
          'ok',
          'action',
          'summaryZh',
          'started',
          'autoRunExemptBlocked',
          'report',
          'discoveredDistros',
          'recommendedPacks',
          'pendingBootstrapJob',
        ],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Env Setup (${String(r.action ?? 'inspect')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const rep = asRecord(r.report);
        if (Object.keys(rep).length > 0) {
          lines.push(
            `GPU: ${String(rep.gpuLabel ?? 'unknown')} | Distro: ${String(rep.distroLabelZh ?? 'unknown')} | Ownership: ${String(rep.ownershipMode ?? 'unknown')}`,
          );
        }
        const distros = Array.isArray(r.discoveredDistros) ? r.discoveredDistros : [];
        if (distros.length > 0) {
          lines.push(`Discovered Local Distros (${distros.length}):`);
          for (const rawD of distros) {
            const d = asRecord(rawD);
            const trustLabel =
              d.coldStartTrusted === true
                ? `ready(${String(d.coldStartTrustAnchor ?? 'trusted')})`
                : `needs_operator_enroll(${String(d.coldStartTrustAnchor ?? 'untrusted_portable')})`;
            lines.push(
              `  - ${sanitizeAngleBracketsForToolText(String(d.labelZh ?? d.distroKind ?? 'distro'))} [${String(d.distroKind ?? 'unknown')}, torch=${String(d.detectedTorchBackend ?? 'unknown')}, models=${String(d.modelSummaryCount ?? 0)}, coldStart=${trustLabel}] :: root=${String(d.rootDir ?? '')} | assets=${String(d.primaryAssetRoot ?? '')}`,
            );
          }
        }
        const customNodes = Array.isArray(r.customNodes) ? r.customNodes : [];
        if (customNodes.length > 0) {
          lines.push(`Curated Custom Nodes (${customNodes.length}):`);
          for (const rawN of customNodes) {
            const n = asRecord(rawN);
            const pathPart =
              typeof n.installedPath === 'string' && n.installedPath ? ` :: ${n.installedPath}` : '';
            lines.push(
              `  - ${String(n.nodeId ?? '')} [${String(n.state ?? 'not_installed')}] — ${sanitizeAngleBracketsForToolText(String(n.titleZh ?? ''))} (tag=${String(n.pinnedTag ?? '')})${pathPart}`,
            );
          }
        }
        const pending = asRecord(r.pendingBootstrapJob);
        if (Object.keys(pending).length > 0) {
          lines.push(
            `Pending Approval Plan: ${String(pending.jobId ?? '')} -> Target: ${String(pending.targetRootDir ?? '')} (started=false, awaiting human confirmation in UI drawer)`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args: unknown, rawResult: unknown) {
        const r = asRecord(rawResult);
        return {
          toolKind: 'env_setup',
          autoRunExemptBlocked: r.autoRunExemptBlocked === true,
          messageZh: r.summaryZh,
        };
      },
    },
    async execute(rawArgs: unknown, exec): Promise<unknown> {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'inspect';

      try {
        if (controller.remoteAction && ['export_cloud_comfy_bundle','connect_remote_comfy','teardown_remote_comfy'].includes(action)) {
          const result = await controller.remoteAction(args,false,exec.signal);
          return {ok:true,action,report:null,discoveredDistros:[],recommendedPacks:[],pendingBootstrapJob:null,
            customNodes:[],pendingCustomNodeJob:null,...result};
        }
        if (action === 'import_local_weight') {
          if (!controller.bootstrapProvisioner) throw new Error('当前宿主不支持导入权重。');
          const result = await controller.bootstrapProvisioner.importLocalModelWeight({ ...args, signal: exec.signal });
          return {
            ok: true, action, ...result, summaryZh: '本地权重已核验并导入。', started: false, autoRunExemptBlocked: false,
            report: null, discoveredDistros: [], recommendedPacks: [], pendingBootstrapJob: null,
            customNodes: [], pendingCustomNodeJob: null,
          };
        }
        const report = controller.inspectEnvironment
          ? await controller.inspectEnvironment()
          : null;
        throwIfAborted(exec.signal);

        if (action === 'list_custom_nodes') {
          const customNodes = controller.customNodeManager
            ? await controller.customNodeManager.listNodes()
            : [];
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action,
            summaryZh: `已读取 ${customNodes.length} 个受控白名单社区扩展节点状态。`,
            started: false,
            autoRunExemptBlocked: false,
            report,
            discoveredDistros: [],
            recommendedPacks: [],
            pendingBootstrapJob: null,
            customNodes,
            pendingCustomNodeJob: null,
          };
        }

        if (action === 'prepare_custom_nodes') {
          if (!controller.customNodeManager) {
            return {
              ok: false,
              action,
              summaryZh: '当前宿主实例未启用扩展节点管家。',
              started: false,
              autoRunExemptBlocked: true,
              report,
              discoveredDistros: [],
              recommendedPacks: [],
              pendingBootstrapJob: null,
              customNodes: [],
              pendingCustomNodeJob: null,
            };
          }
          const rawNodes = Array.isArray(args.selectedCustomNodes)
            ? args.selectedCustomNodes
            : ['comfyui_controlnet_aux'];
          const preparedNodes = await controller.customNodeManager.prepareInstall({
            selectedNodes: rawNodes,
            origin: 'agent_tool',
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);
          const safeNodeJob = controller.customNodeManager.sanitizeJobForAgent(preparedNodes);
          const customNodes = await controller.customNodeManager.listNodes();
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action,
            summaryZh: `已生成 ${preparedNodes.selectedNodes.length} 个白名单扩展节点安装确认单（含 PyTorch 防覆盖版本锁），已推送至「环境与底座 -> 扩展节点」页签，请人工确认后启动安装。`,
            started: false,
            autoRunExemptBlocked: true,
            report,
            discoveredDistros: [],
            recommendedPacks: [],
            pendingBootstrapJob: null,
            customNodes,
            pendingCustomNodeJob: safeNodeJob,
          };
        }

        if (action === 'scan_existing') {
          const customScanDir =
            typeof args.customScanDir === 'string' ? args.customScanDir.trim() : undefined;
          const distros = controller.scanLocalDistros
            ? await controller.scanLocalDistros(customScanDir)
            : [];
          throwIfAborted(exec.signal);
          const needsEnrollCount = distros.filter((d) => d.coldStartTrusted === false).length;
          return {
            ok: true,
            action,
            summaryZh:
              distros.length > 0
                ? needsEnrollCount > 0
                  ? `扫描到 ${distros.length} 个本机可用 ComfyUI 环境（其中 ${needsEnrollCount} 个首次冷启或更新后需在工作台「已有整合包」抽屉点一次人工授权确认，也可直接外部附着连 :8188）。`
                  : `扫描到 ${distros.length} 个本机可用 ComfyUI 环境（可在工作台「环境与底座」抽屉一键无损接入）。`
                : '未在常见盘符路径下扫描到已有 ComfyUI 整合包，可使用一键本地自适应部署功能。',
            started: false,
            autoRunExemptBlocked: false,
            report,
            discoveredDistros: distros,
            recommendedPacks: [],
            pendingBootstrapJob: null,
          };
        }

        if (action === 'prepare_bootstrap') {
          if (!controller.bootstrapProvisioner) {
            return {
              ok: false,
              action,
              summaryZh: '当前宿主实例未启用自动部署器。',
              started: false,
              autoRunExemptBlocked: true,
              report,
              discoveredDistros: [],
              recommendedPacks: [],
              pendingBootstrapJob: null,
            };
          }

          const { gpu, packs } = await controller.bootstrapProvisioner.getHydratedCatalog({
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);
          let chosenPacks: import('../../shared/index.js').BootstrapModelPackId[] = [];

          if (Array.isArray(args.selectedPacks) && args.selectedPacks.length > 0) {
            const { isBootstrapModelPackId } = await import('../../shared/index.js');
            throwIfAborted(exec.signal);
            chosenPacks = args.selectedPacks.filter(isBootstrapModelPackId);
          } else {
            const pref = typeof args.stylePreference === 'string' ? args.stylePreference : 'recommended';
            if (pref === 'anime') {
              chosenPacks = ['illustrious_xl_v20', 'noobai_xl_v11', 'essential_upscale_vae_kit'];
            } else if (pref === 'photoreal') {
              chosenPacks = ['juggernaut_xl_v11', 'realvis_xl_v50', 'essential_upscale_vae_kit'];
            } else if (pref === 'oriental') {
              chosenPacks = ['helloworld_xl_70', 'illustrious_xl_v20', 'essential_upscale_vae_kit'];
            } else if (pref === 'fast') {
              chosenPacks = ['dreamshaper_xl_lightning', 'essential_upscale_vae_kit'];
            } else if (pref === 'multimodal') {
              chosenPacks = gpu.isBlackwellSm120
                ? ['krea2_turbo_nvfp4', 'qwen_image_fp8', 'essential_upscale_vae_kit']
                : gpu.vramTotalBytes > 0 && gpu.vramTotalBytes < 11.5 * 1024 ** 3
                  ? ['krea2_turbo_gguf_q4km', 'essential_upscale_vae_kit']
                  : ['krea2_turbo_fp8', 'qwen_image_fp8', 'essential_upscale_vae_kit'];
            } else {
              const { getRecommendedInitialPacksForGpu } = await import('../../shared/index.js');
              throwIfAborted(exec.signal);
              chosenPacks = [...getRecommendedInitialPacksForGpu(gpu)];
            }
          }

          const mode =
            args.mode === 'models_only' ? 'models_only' : 'full_engine_and_models';
          const targetRootDir =
            typeof args.targetRootDir === 'string' && args.targetRootDir.trim()
              ? args.targetRootDir.trim()
              : undefined;

          throwIfAborted(exec.signal);
          const prepared = await controller.bootstrapProvisioner.preparePlan({
            localReleaseZipPath: typeof args.localReleaseZipPath === 'string' ? args.localReleaseZipPath : undefined,
            mode,
            ...(targetRootDir ? { targetRootDir } : {}),
            selectedPacks: chosenPacks,
            origin: 'agent_tool',
            signal: exec.signal,
          });
          throwIfAborted(exec.signal);

          const safeJob = controller.bootstrapProvisioner.sanitizeJobForAgent(prepared);
          return {
            ok: true,
            action,
            summaryZh: `已按本机显卡（${gpu.modelName}）生成待确认${mode === 'models_only' ? '精选底座下载' : '本地自适应部署'}单（勾选 ${chosenPacks.length} 款模型包），已推送至「环境与底座」抽屉，请人工核对磁盘空间并点击确认后启动。`,
            started: false,
            autoRunExemptBlocked: true,
            report,
            discoveredDistros: [],
            recommendedPacks: packs.filter((p) => chosenPacks.includes(p.packId)),
            pendingBootstrapJob: safeJob,
          };
        }

        // Default: `inspect`
        const catalogInfo = controller.bootstrapProvisioner
          ? await controller.bootstrapProvisioner.getHydratedCatalog({ signal: exec.signal })
          : null;
        throwIfAborted(exec.signal);
        return {
          ok: true,
          action: 'inspect',
          summaryZh: report
            ? `环境体检完成：${report.distroLabelZh}（${report.gpuLabel}，状态：${report.ownershipMode}）。`
            : '已读取基础状态。',
          started: false,
          autoRunExemptBlocked: false,
          report,
          discoveredDistros: [],
          recommendedPacks:
            catalogInfo?.packs.filter((p) => p.defaultRecommended).map((p) => ({
              packId: p.packId,
              titleZh: p.titleZh,
              fitBadgeZh: p.fitBadgeZh,
              installed: p.installed,
            })) ?? [],
          pendingBootstrapJob: controller.bootstrapProvisioner
            ? controller.bootstrapProvisioner.sanitizeJobForAgent(
                controller.bootstrapProvisioner.getActiveJob(),
              )
            : null,
        };
      } catch (err) {
        // R2-22: Never swallow AbortSignal cancellation into a normal tool return object
        if (exec.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '环境诊断/准备异常',
          started: false,
          autoRunExemptBlocked: true,
          report: null,
          discoveredDistros: [],
          recommendedPacks: [],
          pendingBootstrapJob: null,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 9. comfy_workflow_import (Wild .png / .json Workflow X-Ray & Redline Sanitizer)
  // ---------------------------------------------------------------------------
  return { envSetupTool };
}
