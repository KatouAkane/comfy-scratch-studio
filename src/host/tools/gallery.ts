import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import type { ScratchWorkspaceAst } from '../../shared/index.js';
import { GalleryLibraryError } from '../gallery-library.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
} from './common.js';

export function createGalleryTools(controller: HostToolsController) {
  const galleryManageTool: ToolDefinition = {
    name: 'comfy_gallery_manage',
    description:
      '管理持久化作品画廊，支持检索、星标、恢复配方、送入画布、删除，以及净底去白边抠图（extract_clean_cutout）和 45° 黑白网点（render_manga_screentone）。衍生作品独立归档，画布回写保持「先审积木再跑」。',
    parameters: {
      type: 'object',
      additionalProperties:false,
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'sync_outputs',
            'extract_clean_cutout',
            'render_manga_screentone',
            'star',
            'restore',
            'send_to_img2img',
            'send_to_controlnet',
            'send_to_inpaint',
            'delete',
          ],
          description:
            'list=筛选列出画廊作品（首次打开自动只读回填 output/ 下历史 ComfyScratch_* 成图）；sync_outputs=手动增量扫描回填 output/ 目录历史成图；star=设置/取消星标；restore=恢复原工作流配方（不自动出图）；send_to_img2img/send_to_controlnet/send_to_inpaint=将作品送入画布对应输入积木（自动解决互斥冲突且不自动出图）；delete=删除记录并回收无引用资产。',
        },
        entryId: {
          type: 'string',
          description: '目标作品 entryId（或 jobId），用于 star / restore / send_to_* / delete。',
        },
        q: {
          type: 'string',
          description: '仅 list：按标题、提示词、模型名、LoRA 或 Seed 模糊搜索。',
        },
        arch: {
          type: 'string',
          enum: ['all', 'krea2', 'illustrious', 'flux'],
          description: '仅 list：按底座架构筛选（默认 all）。',
        },
        starredOnly: {
          type: 'boolean',
          description: '仅 list：是否仅返回已星标收藏的作品。',
        },
        starred: {
          type: 'boolean',
          description: '仅 star：true 为收藏星标，false 为取消星标（默认 true）。',
        },
        lockSeed: {
          type: 'boolean',
          description: '仅 restore：是否将采样器锁定为原作品 Seed（默认 true）。',
        },
        tolerance: {type:'number',description:'净底容差 8–96'},
        backdropHex: {type:'string',description:'指定净底色 #RRGGBB'},
        defringeStrength: {type:'number',description:'边缘去溢色强度 0 至 1，默认 0.85'},
        screentoneLpi: {type:'number',description:'漫画网线 25–90 LPI'},
        preserveLineArt: {type:'boolean'},
        imageIndex: {
          type: 'number',
          description: '送入画布、净底去白边抠图或渲染黑白网点时的图片索引（默认 0）。',
        },
        limit: {
          type: 'number',
          description: '仅 list：最多返回条数（默认 12，上限 50）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'list') === 'list';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          autoRunExemptBlocked: { type: 'boolean' },
          summaryZh: { type: 'string' },
          totalCount: { type: 'number' },
          entries: { type: 'array', items: { type: 'object' } },
          entryId: { type: 'string' },
          mountedBlockId: { type: 'string' },
          relativePath: { type: 'string' },
          outputImageUrls: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'action', 'summaryZh'],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Gallery (${String(r.action ?? 'list')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const list = Array.isArray(r.entries) ? r.entries : [];
        for (const item of list.slice(0, 10)) {
          const rec = asRecord(item);
          const starMark = rec.starred === true ? '[STAR] ' : '';
          lines.push(
            `- ${starMark}${String(rec.entryId ?? '')} | ${sanitizeAngleBracketsForToolText(String(rec.titleZh ?? ''))} | ${String(rec.arch ?? '')} | Seed #${String(rec.seed ?? '')} | ${String(rec.tier ?? '')}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'list';
      const gallery = controller.galleryLibrary;
      if (!gallery) {
        return {
          ok: false,
          action,
          summaryZh: '当前宿主实例未启用持久化作品画廊服务。',
        };
      }

      try {
        if (action==='extract_clean_cutout'||action==='render_manga_screentone') {
          const {entry,allEntries}=await gallery.postprocess(args,runCtx.signal);
          controller.broadcastSse('gallery_updated',{entries:allEntries,latestEntry:allEntries[0]});
          return {ok:true,action,entryId:entry.entryId,outputImageUrls:entry.imageUrls,summaryZh:'衍生作品已归档 · '+entry.titleZh};
        }
        if (action === 'list') {
          const q = typeof args.q === 'string' ? args.q : undefined;
          const arch =
            args.arch === 'flux' || args.arch === 'krea2' || args.arch === 'illustrious' ? args.arch : 'all';
          const starredOnly = args.starredOnly === true;
          const limit = Math.max(
            1,
            Math.min(50, Math.trunc(typeof args.limit === 'number' ? args.limit : 12)),
          );
          const filtered = await gallery.listEntries({
            ...(q ? { q } : {}),
            arch,
            starredOnly,
          });
          throwIfAborted(runCtx.signal);
          const sliced = filtered.slice(0, limit).map((e) => ({
            entryId: e.entryId,
            jobId: e.jobId,
            titleZh: e.titleZh,
            arch: e.arch,
            tier: e.tier,
            seed: e.seed,
            starred: e.starred,
            baseModelName: e.baseModelName,
            loraNames: e.loraNames,
            createdAt: e.createdAt,
            imageUrls: e.imageUrls,
            ...(e.beforeReferenceImageUrl
              ? { beforeReferenceImageUrl: e.beforeReferenceImageUrl }
              : {}),
          }));
          return {
            ok: true,
            action: 'list',
            totalCount: filtered.length,
            entries: sliced,
            outputImageUrls: sliced.slice(0, 4).flatMap((e) => e.imageUrls.slice(0, 1)),
            summaryZh:
              filtered.length === 0
                ? '作品画廊暂无匹配的持久化成图记录。'
                : `共找到 ${filtered.length} 件持久化作品（展示前 ${sliced.length} 件）。`,
          };
        }

        if (action === 'sync_outputs') {
          const synced = await gallery.syncLegacyOutputs();
          throwIfAborted(runCtx.signal);
          if (synced.importedCount > 0) {
            controller.broadcastSse('gallery_updated', {
              entries: synced.allEntries,
              latestEntry: synced.allEntries[0] ?? null,
            });
          }
          const sliced = synced.allEntries.slice(0, 12).map((e) => ({
            entryId: e.entryId,
            jobId: e.jobId,
            titleZh: e.titleZh,
            arch: e.arch,
            tier: e.tier,
            seed: e.seed,
            starred: e.starred,
            baseModelName: e.baseModelName,
            loraNames: e.loraNames,
            createdAt: e.createdAt,
            imageUrls: e.imageUrls,
          }));
          return {
            ok: true,
            action: 'sync_outputs',
            totalCount: synced.allEntries.length,
            entries: sliced,
            outputImageUrls: sliced.slice(0, 4).flatMap((e) => e.imageUrls.slice(0, 1)),
            summaryZh:
              synced.importedCount > 0
                ? `已从 output/ 目录只读回填 ${synced.importedCount} 张历史成图至画廊（当前共 ${synced.allEntries.length} 件）。`
                : `output/ 目录暂无未收录的新历史成图（当前画廊共 ${synced.allEntries.length} 件）。`,
          };
        }

        const entryId = typeof args.entryId === 'string' ? args.entryId.trim() : '';
        if (!entryId) {
          return {
            ok: false,
            action,
            summaryZh: `操作 ${action} 需要提供目标作品 entryId（可先调用 comfy_gallery_manage action="list" 查询）。`,
          };
        }

        if (action === 'star') {
          const starred = args.starred !== false;
          const updated = await gallery.setStarred(entryId, starred);
          throwIfAborted(runCtx.signal);
          controller.broadcastSse('gallery_updated', {
            entries: updated.allEntries,
            latestEntry: updated.entry,
          });
          return {
            ok: true,
            action: 'star',
            entryId: updated.entry.entryId,
            totalCount: updated.allEntries.length,
            outputImageUrls: updated.entry.imageUrls.slice(0, 1),
            summaryZh: starred
              ? `已将作品「${updated.entry.titleZh}」设为星标收藏（将永久豁免 200 条自动淘汰）。`
              : `已取消作品「${updated.entry.titleZh}」的星标收藏。`,
          };
        }

        if (action === 'delete') {
          const removed = await gallery.deleteEntry(entryId);
          throwIfAborted(runCtx.signal);
          controller.broadcastSse('gallery_updated', {
            entries: removed.allEntries,
            latestEntry: removed.allEntries[0] ?? null,
          });
          return {
            ok: true,
            action: 'delete',
            entryId: removed.deleted.entryId,
            totalCount: removed.allEntries.length,
            summaryZh: `已从画廊删除作品「${removed.deleted.titleZh}」并清理 ${removed.removedAssetFiles.length} 个无引用资产文件。`,
          };
        }

        if (action === 'restore') {
          const entry = await gallery.findEntry(entryId);
          throwIfAborted(runCtx.signal);
          if (!entry) {
            return {
              ok: false,
              action: 'restore',
              summaryZh: `未找到画廊作品「${entryId}」。`,
            };
          }
          const lockSeed = args.lockSeed !== false;
          const restoredAst = gallery.instantiateRestoredWorkspace(entry, {
            lockSeed,
            forceReviewFirst: true,
          });
          const compiled = controller.setWorkspace(restoredAst, {
            source: 'agent_tool',
            awaitingUserApproval: true,
            actionSummaryZh: lockSeed
              ? `已从画廊恢复「${entry.titleZh}」并锁定 Seed #${entry.seed}（待用户审阅确认）`
              : `已从画廊恢复「${entry.titleZh}」配方（待用户审阅确认）`,
          });
          return {
            ok: true,
            action: 'restore',
            entryId: entry.entryId,
            autoRunExemptBlocked: true,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            seed: compiled.seed,
            outputImageUrls: entry.imageUrls.slice(0, 1),
            summaryZh: `已恢复画廊作品「${entry.titleZh}」积木配方${lockSeed ? `（锁定 Seed #${entry.seed}）` : ''}，已保持「先审积木再跑」门禁，未自动触发出图。`,
          };
        }

        if (
          action === 'send_to_img2img' ||
          action === 'send_to_controlnet' ||
          action === 'send_to_inpaint'
        ) {
          const target =
            action === 'send_to_img2img'
              ? 'img2img'
              : action === 'send_to_controlnet'
                ? 'controlnet'
                : 'inpaint';
          const imageIndex =
            typeof args.imageIndex === 'number' && Number.isFinite(args.imageIndex)
              ? args.imageIndex
              : 0;
          const sent = await gallery.sendEntryToWorkspaceInput({
            entryId,
            imageIndex,
            target,
            currentWorkspace: controller.getWorkspace(),
            inputDir: controller.processManager.activeInputDir,
            frozenInputDir: controller.processManager.activeFrozenInputDir,
          });
          throwIfAborted(runCtx.signal);
          // Enforce review_first on agent-driven canvas mutations (NEVER silent generate)
          const safeWorkspace: ScratchWorkspaceAst = {
            ...sent.workspace,
            gateMode: 'review_first',
            blocks: sent.workspace.blocks[sent.workspace.rootHatId]
              ? {
                  ...sent.workspace.blocks,
                  [sent.workspace.rootHatId]: {
                    ...sent.workspace.blocks[sent.workspace.rootHatId]!,
                    params: {
                      ...sent.workspace.blocks[sent.workspace.rootHatId]!.params,
                      gateMode: 'review_first',
                    },
                  },
                }
              : sent.workspace.blocks,
          };
          const compiled = controller.setWorkspace(safeWorkspace, {
            source: 'agent_tool',
            changedBlockIds: [sent.mountedBlockId],
            awaitingUserApproval: true,
            actionSummaryZh: `已将画廊作品「${sent.entry.titleZh}」送入 ${target} 积木（待用户审阅确认）`,
          });
          return {
            ok: true,
            action,
            entryId: sent.entry.entryId,
            mountedBlockId: sent.mountedBlockId,
            relativePath: sent.relativePath,
            autoRunExemptBlocked: true,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            outputImageUrls: sent.entry.imageUrls.slice(0, 1),
            summaryZh: `已将画廊作品「${sent.entry.titleZh}」原子复制入 input/${sent.relativePath} 并挂载至画布 ${target} 积木（自动清理互斥冲突，保持「先审积木再跑」未静默出图）。`,
          };
        }

        return {
          ok: false,
          action,
          summaryZh: `不支持的画廊操作 action="${action}"。`,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        if (err instanceof GalleryLibraryError) {
          return {
            ok: false,
            action,
            summaryZh: err.message,
          };
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '作品画廊操作异常',
          ...(err instanceof Error && 'code' in err && typeof err.code==='string'?{code:err.code}:{}),
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 11. comfy_batch_sweep (T016 Serial Safe Seed N-Draw & X/Y Parameter Grid)
  // ---------------------------------------------------------------------------
  return { galleryManageTool };
}
