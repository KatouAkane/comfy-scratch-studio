import {
  buildPresetWorkspaceAst,
  isHardwareTierId,
  isQuickStylePresetId,
  QUICK_STYLE_PRESETS,
} from '../../compiler/index.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import type { CustomStylePresetRecord, QuickStylePresetId, ScratchWorkspaceAst } from '../../shared/index.js';
import { PresetLibraryError } from '../preset-library.js';
import { decodeCspackRecipes } from '../cspack-decoder.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
  resolveBuiltInWorkspaceId,
  applyPresetWithDiffAndOptionalPreservation,
} from './common.js';

export const MCP_CONTENT_LIMIT = 512 * 1024;

export function createPresetTools(controller: HostToolsController) {
  const serializeCustomPresetSummary = (item: CustomStylePresetRecord) => ({
    presetId: item.presetId,
    labelZh: item.labelZh,
    summaryZh: item.summaryZh,
    arch: item.arch,
    defaultTier: item.defaultTier,
    loraNames: [...item.loraNames],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  });

  const buildBuiltInPresetsSummary = () =>
    (Object.keys(QUICK_STYLE_PRESETS) as QuickStylePresetId[]).map((presetId) => {
      const item = QUICK_STYLE_PRESETS[presetId];
      return {
        presetId,
        labelZh: item.labelZh,
        summaryZh: item.summaryZh,
        arch: item.arch,
        defaultTier: item.defaultTier,
        protectedBuiltIn: true,
      };
    });

  const presetManageTool: ToolDefinition = {
    name: 'comfy_preset_manage',
    description:
      'Manage macros and .csrecipe.json files. List, save, apply, or delete persistent custom Scratch workflow templates stored in ComfyUI-Shared/templates/custom-presets.json. Built-in presets remain protected. Saving or applying a template NEVER flips gateMode to auto_run and NEVER starts image generation.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'save', 'apply', 'delete','list_macros','save_macro','unpack_macro','delete_macro','export_csrecipe','import_csrecipe','import_cspack'],
          description:
            'Template library action: list all built-in and custom templates, save current Scratch canvas as a custom card, apply a template to the canvas, or delete a custom template.',
        },
        macroId:{type:'string'}, macroBlockId:{type:'string'}, csrecipeJson:{type:'string'}, outputPath:{type:'string'},
        cspackBase64: { type: 'string', description: 'For import_cspack only: canonical Base64 of a sealed CSPACK. Validates for review; never applies or queues.' },
        blockIds:{type:'array',items:{type:'string'}},
        exposedKnobs:{type:'array',items:{type:'object', additionalProperties:false,
          required:['targetInnerBlockId','paramKey'],properties:{knobId:{type:'string'},labelZh:{type:'string'},
            targetInnerBlockId:{type:'string'},paramKey:{type:'string'}}}},
        presetId: {
          type: 'string',
          description:
            'Target preset ID or Chinese title (required for apply/delete; optional when updating a specific custom_* preset on save).',
        },
        labelZh: {
          type: 'string',
          description:
            'Human-readable Chinese card title when action="save" (e.g., "雨夜霓虹电影光 · Krea2").',
        },
        summaryZh: {
          type: 'string',
          description:
            'Optional subtitle shown on the template card when action="save". Auto-generated from arch/tier/steps/LoRA if omitted.',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional safety tier override when action="apply".',
        },
        preserveCustomBlocks: {
          type: 'boolean',
          description:
            'Optional when action="apply": set true to keep user-added post-processing blocks (e.g. image_pixel_upscale / detailer_face_refine) on the newly applied preset.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          messageZh: { type: 'string' },
          activePresetId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          changedBlockIds: { type: 'array', items: { type: 'string' } },
          removedBlockIds: { type: 'array', items: { type: 'string' } },
          preservedBlockIds: { type: 'array', items: { type: 'string' } },
          builtInPresets: { type: 'array', items: { type: 'object' } },
          customPresets: { type: 'array', items: { type: 'object' } },
          savedPreset: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          deletedPresetId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          customMacros:{type:'array',items:{type:'object'}}, savedMacro:{type:'object'},
          csrecipeJson:{type:'string'}, dependencyReport:{type:'object'},
          cspackReview: { type: 'object' },
          submittedToQueue: { type: 'boolean' },
        },
        required: [
          'ok',
          'action',
          'messageZh',
          'activePresetId',
          'builtInPresets',
          'customPresets',
          'savedPreset',
          'deletedPresetId',
          'submittedToQueue',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const builtIns = Array.isArray(value.builtInPresets) ? value.builtInPresets : [];
        const customs = Array.isArray(value.customPresets) ? value.customPresets : [];
        const removedIds = Array.isArray(value.removedBlockIds)
          ? (value.removedBlockIds as string[])
          : [];
        const preservedIds = Array.isArray(value.preservedBlockIds)
          ? (value.preservedBlockIds as string[])
          : [];
        const lines: string[] = [
          `Preset Library [${String(value.action ?? '')}] (${value.ok === true ? 'OK' : 'REJECTED'}): ${sanitizeAngleBracketsForToolText(String(value.messageZh ?? ''))}`,
          `Active Preset: ${typeof value.activePresetId === 'string' && value.activePresetId ? value.activePresetId : '(none / customized)'} | Built-in: ${builtIns.length} | Custom: ${customs.length}`,
          ...(removedIds.length > 0
            ? [
                `Removed Blocks (${removedIds.length}): ${removedIds.join(', ')} (可传 preserveCustomBlocks=true 保留自定义放大/精修积木)`,
              ]
            : []),
          ...(preservedIds.length > 0
            ? [`Preserved Custom Blocks (${preservedIds.length}): ${preservedIds.join(', ')}`]
            : []),
        ];
        for (const rawItem of builtIns) {
          const p = asRecord(rawItem);
          lines.push(
            `  [Built-in] ${String(p.presetId ?? '')} — ${sanitizeAngleBracketsForToolText(String(p.labelZh ?? ''))} (${String(p.arch ?? '')}, ${String(p.defaultTier ?? '')})`,
          );
        }
        for (const rawItem of customs) {
          const p = asRecord(rawItem);
          const loras = Array.isArray(p.loraNames) && p.loraNames.length > 0 ? ` | LoRA=${(p.loraNames as string[]).join(',')}` : '';
          lines.push(
            `  [Custom] ${String(p.presetId ?? '')} — ${sanitizeAngleBracketsForToolText(String(p.labelZh ?? ''))} (${String(p.arch ?? '')}, ${String(p.defaultTier ?? '')}${loras}) :: ${sanitizeAngleBracketsForToolText(String(p.summaryZh ?? ''))}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const saved = asRecord(value.savedPreset);
        const customs = Array.isArray(value.customPresets) ? value.customPresets : [];
        return {
          toolKind: 'preset_manage',
          ok: value.ok === true,
          applied: value.ok === true && value.action !== 'import_cspack',
          action: value.action ?? 'list',
          messageZh: value.messageZh ?? '',
          activePresetId: value.activePresetId ?? null,
          customCount: customs.length,
          ...(typeof saved.arch === 'string' ? { arch: saved.arch } : {}),
          ...(typeof saved.defaultTier === 'string' ? { tier: saved.defaultTier } : {}),
        };
      },
    },
    isConcurrencySafe: (rawArgs) => ['list','list_macros'].includes(String(asRecord(rawArgs).action)),
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action : 'list';
      const builtInPresets = buildBuiltInPresetsSummary();
      const readActivePresetId = (ws: ScratchWorkspaceAst): string | null => {
        const raw = ws.blocks[ws.rootHatId]?.params.presetId;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
      };

      if (action === 'import_cspack') {
        const result = { action, activePresetId: null, builtInPresets: [], customPresets: [],
          savedPreset: null, deletedPresetId: null, submittedToQueue: false };
        try {
          const encoded = args.cspackBase64;
          if (Object.keys(args).some(key => key !== 'action' && key !== 'cspackBase64') ||
              typeof encoded !== 'string' || encoded.length === 0 || encoded.length > 2_796_204) {
            throw new Error('Invalid request');
          }
          const bytes = Buffer.from(encoded, 'base64');
          if (bytes.toString('base64') !== encoded) throw new Error('Noncanonical encoding');
          const review = decodeCspackRecipes(bytes);
          return { ...result, ok: true, messageZh: '配方包校验通过，仅预检，未应用或入队。',
            cspackReview: { count: review.recipes.length, sha256: review.sha256, gateMode: 'review_first' } };
        } catch {
          return { ...result, ok: false, messageZh: '配方包未通过格式、容量或校验检查。' };
        }
      }

      if (!controller.presetLibrary) {
        return {
          ok: false,
          action,
          messageZh: '当前宿主未挂载 PresetLibrary，无法管理持久化自定义模板。',
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: [],
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      }

      try {
        if (controller.macroActions && ['list_macros','save_macro','unpack_macro','delete_macro','export_csrecipe','import_csrecipe'].includes(action)) {
          const result = await controller.macroActions(args,exec.signal);
          const response = { ok:true,action, messageZh:'组合积木与配方操作完成', activePresetId:readActivePresetId(controller.getWorkspace()),
            builtInPresets,customPresets:controller.presetLibrary.getCachedList().map(serializeCustomPresetSummary),
            savedPreset:null,deletedPresetId:null,submittedToQueue:false,...result };
          if (action === 'export_csrecipe' && Buffer.byteLength(JSON.stringify(response)) > MCP_CONTENT_LIMIT) {
            const saved = typeof args.outputPath === 'string' && !!args.outputPath;
            return { ok:saved, action, activePresetId:null, builtInPresets:[], customPresets:[],
              savedPreset:null, deletedPresetId:null, submittedToQueue:false,
              messageZh:saved ? '配方已保存至 ' + args.outputPath :
                '配方响应超过内联上限，请指定共享目录内的 outputPath（如 exports/work.csrecipe.json）重新导出。' };
          }
          return response;
        }
        if (action === 'list') {
          const list = await controller.presetLibrary.listPresets();
          throwIfAborted(exec.signal);
          return {
            ok: true,
            action: 'list',
            messageZh: `已读取 ${builtInPresets.length} 个官方预设与 ${list.length} 个自定义模板。`,
            activePresetId: readActivePresetId(controller.getWorkspace()),
            builtInPresets,
            customPresets: list.map(serializeCustomPresetSummary),
            savedPreset: null,
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'save') {
          const labelZh = typeof args.labelZh === 'string' ? args.labelZh : '';
          const summaryZh = typeof args.summaryZh === 'string' ? args.summaryZh : undefined;
          const presetId = typeof args.presetId === 'string' ? args.presetId : undefined;
          const currentWs = controller.getWorkspace();
          const saved = await controller.presetLibrary.savePreset({
            workspace: currentWs,
            labelZh,
            ...(summaryZh !== undefined ? { summaryZh } : {}),
            ...(presetId !== undefined ? { presetId } : {}),
          });
          throwIfAborted(exec.signal);

          const rootHat = currentWs.blocks[currentWs.rootHatId];
          const stampedWs: ScratchWorkspaceAst = rootHat
            ? {
                ...currentWs,
                title: saved.preset.labelZh,
                blocks: {
                  ...currentWs.blocks,
                  [currentWs.rootHatId]: {
                    ...rootHat,
                    params: {
                      ...rootHat.params,
                      presetId: saved.preset.presetId,
                    },
                  },
                },
                updatedAt: new Date().toISOString(),
              }
            : currentWs;

          controller.broadcastSse('presets_updated', {
            customPresets: saved.allPresets,
          });
          controller.setWorkspace(stampedWs, {
            source: 'agent_tool',
            changedBlockIds: [currentWs.rootHatId],
            actionSummaryZh: `${saved.created ? '保存新自定义模板' : '更新自定义模板'}「${saved.preset.labelZh}」`,
          });

          return {
            ok: true,
            action: 'save',
            messageZh: `已${saved.created ? '保存新' : '更新'}自定义模板「${saved.preset.labelZh}」（ID: ${saved.preset.presetId}），工作台顶部模板栏已同步出现该卡片。`,
            activePresetId: saved.preset.presetId,
            builtInPresets,
            customPresets: saved.allPresets.map(serializeCustomPresetSummary),
            savedPreset: serializeCustomPresetSummary(saved.preset),
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'apply') {
          const target = typeof args.presetId === 'string' ? args.presetId.trim() : '';
          if (!target) {
            const list = await controller.presetLibrary.listPresets();
            return {
              ok: false,
              action: 'apply',
              messageZh: '请通过 presetId 指定要展开的模板 ID 或中文标题。',
              activePresetId: readActivePresetId(controller.getWorkspace()),
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const currentWs = controller.getWorkspace();
          const tierOverride = isHardwareTierId(args.tier) ? args.tier : undefined;
          const preserveCustomBlocks = args.preserveCustomBlocks === true;

          if (isQuickStylePresetId(target)) {
            const builtInMeta = QUICK_STYLE_PRESETS[target];
            const cleanWsId = resolveBuiltInWorkspaceId(currentWs.workspaceId);
            const rawExpanded = buildPresetWorkspaceAst(target, {
              workspaceId: cleanWsId,
              gateMode: currentWs.gateMode,
              tier: tierOverride ?? builtInMeta.defaultTier,
            });
            const diffed = applyPresetWithDiffAndOptionalPreservation(
              currentWs,
              rawExpanded,
              preserveCustomBlocks,
            );
            controller.setWorkspace(diffed.workspace, {
              source: 'agent_tool',
              changedBlockIds: diffed.changedBlockIds,
              actionSummaryZh: `切换至内置预设「${builtInMeta.labelZh}」`,
            });
            const list = await controller.presetLibrary.listPresets();
            const removedNote =
              diffed.removedBlockIds.length > 0
                ? `；已移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}`
                : diffed.preservedBlockIds.length > 0
                  ? `；已保留附加积木: ${diffed.preservedBlockIds.join(', ')}`
                  : '';
            return {
              ok: true,
              action: 'apply',
              messageZh: `已展开内置预设「${builtInMeta.labelZh}」（保留门禁模式 ${currentWs.gateMode}，未自动入队生图${removedNote}）。`,
              activePresetId: target,
              changedBlockIds: diffed.changedBlockIds,
              removedBlockIds: diffed.removedBlockIds,
              preservedBlockIds: diffed.preservedBlockIds,
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const customRecord = await controller.presetLibrary.findPreset(target);
          throwIfAborted(exec.signal);
          if (!customRecord) {
            const list = await controller.presetLibrary.listPresets();
            return {
              ok: false,
              action: 'apply',
              messageZh: `未找到模板「${target}」。`,
              activePresetId: readActivePresetId(currentWs),
              changedBlockIds: [],
              removedBlockIds: [],
              preservedBlockIds: [],
              builtInPresets,
              customPresets: list.map(serializeCustomPresetSummary),
              savedPreset: null,
              deletedPresetId: null,
              submittedToQueue: false,
            };
          }

          const rawInstantiated = controller.presetLibrary.instantiateWorkspace(customRecord, {
            currentGateMode: currentWs.gateMode,
            ...(tierOverride ? { tierOverride } : {}),
          });
          const diffed = applyPresetWithDiffAndOptionalPreservation(
            currentWs,
            rawInstantiated,
            preserveCustomBlocks,
          );
          controller.setWorkspace(diffed.workspace, {
            source: 'agent_tool',
            changedBlockIds: diffed.changedBlockIds,
            actionSummaryZh: `展开自定义模板「${customRecord.labelZh}」`,
          });
          const list = await controller.presetLibrary.listPresets();
          const removedNote =
            diffed.removedBlockIds.length > 0
              ? `；已移除旧画布附加积木: ${diffed.removedBlockIds.join(', ')}`
              : diffed.preservedBlockIds.length > 0
                ? `；已保留附加积木: ${diffed.preservedBlockIds.join(', ')}`
                : '';
          return {
            ok: true,
            action: 'apply',
            messageZh: `已展开自定义模板「${customRecord.labelZh}」（保留门禁模式 ${currentWs.gateMode}，未自动入队生图${removedNote}）。`,
            activePresetId: customRecord.presetId,
            changedBlockIds: diffed.changedBlockIds,
            removedBlockIds: diffed.removedBlockIds,
            preservedBlockIds: diffed.preservedBlockIds,
            builtInPresets,
            customPresets: list.map(serializeCustomPresetSummary),
            savedPreset: serializeCustomPresetSummary(customRecord),
            deletedPresetId: null,
            submittedToQueue: false,
          };
        }

        if (action === 'delete') {
          const target = typeof args.presetId === 'string' ? args.presetId.trim() : '';
          const removed = await controller.presetLibrary.deletePreset(target);
          throwIfAborted(exec.signal);
          controller.broadcastSse('presets_updated', {
            customPresets: removed.allPresets,
          });
          const currentWs = controller.getWorkspace();
          const rootHat = currentWs.blocks[currentWs.rootHatId];
          const matchesDeletedPreset = Boolean(
            rootHat && rootHat.params.presetId === removed.deleted.presetId,
          );
          const matchesDeletedWsId =
            currentWs.workspaceId === `ws_${removed.deleted.presetId}`;
          if (matchesDeletedPreset || matchesDeletedWsId) {
            controller.setWorkspace(
              {
                ...currentWs,
                ...(matchesDeletedWsId ? { workspaceId: 'ws_default' } : {}),
                blocks:
                  matchesDeletedPreset && rootHat
                    ? {
                        ...currentWs.blocks,
                        [currentWs.rootHatId]: {
                          ...rootHat,
                          params: {
                            ...rootHat.params,
                            presetId: '',
                          },
                        },
                      }
                    : currentWs.blocks,
                updatedAt: new Date().toISOString(),
              },
              {
                source: 'agent_tool',
                changedBlockIds: [currentWs.rootHatId],
                actionSummaryZh: `删除自定义模板「${removed.deleted.labelZh}」`,
              },
            );
          }
          return {
            ok: true,
            action: 'delete',
            messageZh: `已删除自定义模板「${removed.deleted.labelZh}」（ID: ${removed.deleted.presetId}）。`,
            activePresetId: readActivePresetId(controller.getWorkspace()),
            builtInPresets,
            customPresets: removed.allPresets.map(serializeCustomPresetSummary),
            savedPreset: null,
            deletedPresetId: removed.deleted.presetId,
            submittedToQueue: false,
          };
        }

        const list = await controller.presetLibrary.listPresets();
        return {
          ok: false,
          action,
          messageZh: `未知模板操作 action="${action}"。`,
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: list.map(serializeCustomPresetSummary),
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      } catch (err) {
        const list = await controller.presetLibrary.listPresets().catch(() => []);
        const msg =
          err instanceof PresetLibraryError || err instanceof Error
            ? err.message
            : '自定义模板操作异常';
        return {
          ok: false,
          action,
          messageZh: msg,
          activePresetId: readActivePresetId(controller.getWorkspace()),
          builtInPresets,
          customPresets: list.map(serializeCustomPresetSummary),
          savedPreset: null,
          deletedPresetId: null,
          submittedToQueue: false,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 8. comfy_env_setup (Hardware & Distro Diagnosis + Pending Bootstrap Plan)
  // ---------------------------------------------------------------------------
  return { presetManageTool };
}
