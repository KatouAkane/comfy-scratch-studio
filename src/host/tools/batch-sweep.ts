import { isValidSweepAxisKind, SweepPlanError } from '../../compiler/index.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import type { BatchSweepPlanRequest, SeedDrawCount, SweepAxisSpec } from '../../shared/index.js';
import { BatchSweepError } from '../batch-sweep-manager.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
} from './common.js';

export function createBatchSweepTools(controller: HostToolsController) {
  const batchSweepTool: ToolDefinition = {
    name: 'comfy_batch_sweep',
    description:
      '管理串行安全（严格 batch_size=1、concurrency=1）的 Seed N 连抽（2/4/8 张）与 X/Y 参数对比网格（X: 2..4 档 × Y: 1..4 档，最多 16 格，自动拼合零原生依赖 PNG 表头总览海报入画廊）。支持查询进度（status）、规划连抽草案（plan_seed_draw）、规划 X/Y 参数对比网格（plan_xy_grid）、中止剩余格（cancel）及将满意单元格参数与锁定 Seed 写回画布（apply_cell）。严守非静默出图门禁：review_first 模式下 plan_* 仅生成通过全格红线预检的待确认草案（0 任务入队），apply_cell 强制 review_first 且不自动出图。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'plan_seed_draw', 'plan_xy_grid', 'cancel', 'apply_cell'],
          description:
            'status=查询当前/最近批次进度与海报；plan_seed_draw=规划 2/4/8 连抽；plan_xy_grid=规划 X/Y 控制变量对比网格；cancel=中止当前批次与剩余格；apply_cell=采纳指定单元格完整参数与锁定 Seed 回画布（不自动出图）。',
        },
        seedDrawCount: {
          type: 'number',
          enum: [2, 4, 8],
          description: '仅 plan_seed_draw：串行连抽张数（仅允许 2、4 或 8，默认 4）。',
        },
        targetQueue: {
          type: 'string',
          enum: ['normal', 'idle'],
          description: '执行队列通道：normal=立即串行执行，idle=投入「离开电脑 · 闲时队列」（默认 normal）。',
        },
        baseSeed: {
          type: 'number',
          description: '可选基准种子（X/Y 网格用于控制变量锁死同一基准 Seed；不传则继承当前画布或派生非禁用 Seed）。',
        },
        xAxisKind: {
          type: 'string',
          enum: [
            'seed',
            'steps',
            'cfg',
            'denoise',
            'lora_strength',
            'controlnet_strength',
            'prompt_variant',
            'tier',
          ],
          description: '仅 plan_xy_grid：X 轴调参维度（必填）。',
        },
        xValues: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          description: '仅 plan_xy_grid：X 轴取值数组（2～4 档）。',
        },
        xTargetBlockId: {
          type: 'string',
          description: '可选：X 轴扫描 lora_strength / controlnet_strength 时指定目标积木 ID。',
        },
        xPromptVariantMode: {
          type: 'string',
          enum: ['append_suffix', 'replace_segment'],
          description: '可选：X 轴为 prompt_variant 时的修改方式（默认 append_suffix）。',
        },
        xPromptReplaceTarget: {
          type: 'string',
          description: '可选：X 轴为 prompt_variant 且模式为 replace_segment 时的待替换原片段。',
        },
        yAxisKind: {
          type: 'string',
          enum: [
            'seed',
            'steps',
            'cfg',
            'denoise',
            'lora_strength',
            'controlnet_strength',
            'prompt_variant',
            'tier',
          ],
          description: '仅 plan_xy_grid：可选 Y 轴调参维度。',
        },
        yValues: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          description: '仅 plan_xy_grid：可选 Y 轴取值数组（1～4 档）。',
        },
        yTargetBlockId: {
          type: 'string',
          description: '可选：Y 轴扫描 lora_strength / controlnet_strength 时指定目标积木 ID。',
        },
        yPromptVariantMode: {
          type: 'string',
          enum: ['append_suffix', 'replace_segment'],
          description: '可选：Y 轴为 prompt_variant 时的修改方式（默认 append_suffix）。',
        },
        yPromptReplaceTarget: {
          type: 'string',
          description: '可选：Y 轴为 prompt_variant 且模式为 replace_segment 时的待替换原片段。',
        },
        generatePoster: {
          type: 'boolean',
          description: '完成后是否自动拼合带表头 PNG 总览海报并持久化入画廊（默认 true）。',
        },
        titleZh: {
          type: 'string',
          description: '可选自定义批次标题。',
        },
        sweepId: {
          type: 'string',
          description: '可选目标批次 ID（用于 cancel / apply_cell）。',
        },
        cellIndex: {
          type: 'number',
          description: '仅 apply_cell：目标单元格 0-based 序号。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'status') === 'status';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          status: { type: 'string' },
          sweepStatus: { type: 'string' },
          requiresManualApproval: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          sweepId: { type: 'string' },
          mode: { type: 'string' },
          rows: { type: 'number' },
          cols: { type: 'number' },
          totalCells: { type: 'number' },
          succeededCount: { type: 'number' },
          cellIndex: { type: 'number' },
          seed: { type: 'number' },
          blockedCellIndices: { type: 'array', items: { type: 'number' } },
          posterImageUrl: { type: 'string' },
          outputImageUrls: { type: 'array', items: { type: 'string' } },
          summaryZh: { type: 'string' },
        },
        required: ['ok', 'action', 'summaryZh'],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `BatchSweep (${String(r.action ?? 'status')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        if (typeof r.sweepId === 'string' && r.sweepId) {
          lines.push(
            `- sweepId=${r.sweepId} | status=${String(r.sweepStatus ?? r.status ?? '')} | cells=${String(r.succeededCount ?? 0)}/${String(r.totalCells ?? 0)}`,
          );
        }
        if (typeof r.posterImageUrl === 'string' && r.posterImageUrl) {
          lines.push(`- poster=${r.posterImageUrl}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = typeof args.action === 'string' ? args.action.trim() : 'status';
      const manager = controller.batchSweepManager;
      if (!manager) {
        return {
          ok: false,
          action,
          summaryZh: '当前宿主实例未启用串行批次与 X/Y 对比网格引擎。',
        };
      }

      try {
        if (action === 'status') {
          const sweep = manager.getActiveSweep();
          if (!sweep) {
            return {
              ok: true,
              action: 'status',
              status: 'idle',
              summaryZh: '当前暂无运行中或历史串行批次任务。',
            };
          }
          const thumbs = [
            ...(sweep.posterImageUrl ? [sweep.posterImageUrl] : []),
            ...sweep.cells
              .map((c) => c.outputImageUrl)
              .filter((u): u is string => typeof u === 'string' && u.length > 0),
          ].slice(0, 4);
          return {
            ok: true,
            action: 'status',
            status:
              sweep.status === 'draft_awaiting_approval' ? 'awaiting_user_approval' : sweep.status,
            sweepStatus: sweep.status,
            requiresManualApproval: sweep.requiresManualApproval,
            sweepId: sweep.sweepId,
            mode: sweep.mode,
            rows: sweep.rows,
            cols: sweep.cols,
            totalCells: sweep.totalCells,
            succeededCount: sweep.succeededCount,
            ...(sweep.posterImageUrl ? { posterImageUrl: sweep.posterImageUrl } : {}),
            outputImageUrls: thumbs,
            summaryZh: `${sweep.titleZh}（${sweep.status}，已完成 ${sweep.succeededCount}/${sweep.totalCells} 格${sweep.stopReasonZh ? `；${sweep.stopReasonZh}` : ''}）`,
          };
        }

        if (action === 'cancel') {
          const sweepId = typeof args.sweepId === 'string' ? args.sweepId.trim() : undefined;
          const cancelled = await manager.cancelSweep(sweepId || undefined);
          throwIfAborted(runCtx.signal);
          if (!cancelled) {
            return {
              ok: true,
              action: 'cancel',
              status: 'idle',
              summaryZh: '当前没有正在执行或待确认的批次任务。',
            };
          }
          return {
            ok: true,
            action: 'cancel',
            status: cancelled.status,
            sweepStatus: cancelled.status,
            sweepId: cancelled.sweepId,
            totalCells: cancelled.totalCells,
            succeededCount: cancelled.succeededCount,
            summaryZh:
              cancelled.stopReasonZh ??
              `已中止批次 ${cancelled.sweepId}（已完成 ${cancelled.succeededCount}/${cancelled.totalCells} 格）。`,
          };
        }

        if (action === 'apply_cell') {
          const rawCellIdx = args.cellIndex;
          if (typeof rawCellIdx !== 'number' || !Number.isFinite(rawCellIdx) || rawCellIdx < 0) {
            return {
              ok: false,
              action: 'apply_cell',
              summaryZh: 'apply_cell 需要提供有效的非负整数 cellIndex（0-based）。',
            };
          }
          const sweepId = typeof args.sweepId === 'string' ? args.sweepId.trim() : undefined;
          const applied = manager.getCellWorkspaceForApply({
            cellIndex: Math.trunc(rawCellIdx),
            ...(sweepId ? { sweepId } : {}),
          });
          const compiled = controller.setWorkspace(applied.workspace, {
            source: 'agent_tool',
            awaitingUserApproval: true,
            actionSummaryZh: `已采纳批次第 ${applied.cell.cellIndex + 1} 格参数（${applied.cell.summaryZh}）回画布，保持「先审积木再跑」`,
          });
          return {
            ok: true,
            action: 'apply_cell',
            status: 'applied',
            autoRunExemptBlocked: true,
            sweepId: applied.sweepId,
            cellIndex: applied.cell.cellIndex,
            seed: applied.cell.seed,
            compileOk: compiled.ok,
            arch: compiled.arch,
            tier: compiled.tier,
            ...(applied.cell.outputImageUrl
              ? { outputImageUrls: [applied.cell.outputImageUrl] }
              : {}),
            summaryZh: `已将第 ${applied.cell.cellIndex + 1} 格完整参数与锁定 Seed (#${applied.cell.seed}) 写回主画布，已剥离瞬态字段并强制「先审积木再跑」（未静默出图）。`,
          };
        }

        if (action === 'plan_seed_draw' || action === 'plan_xy_grid') {
          const targetQueue: 'normal' | 'idle' = args.targetQueue === 'idle' ? 'idle' : 'normal';
          const generatePoster = args.generatePoster !== false;
          const titleZh = typeof args.titleZh === 'string' ? args.titleZh.trim() : undefined;
          const baseSeed =
            typeof args.baseSeed === 'number' && Number.isFinite(args.baseSeed)
              ? Math.trunc(args.baseSeed)
              : undefined;

          let planReq: BatchSweepPlanRequest;
          if (action === 'plan_seed_draw') {
            const rawCount =
              typeof args.seedDrawCount === 'number' ? Math.trunc(args.seedDrawCount) : 4;
            planReq = {
              mode: 'seed_draw',
              seedDrawCount: rawCount as SeedDrawCount,
              targetQueue,
              generatePoster,
              ...(baseSeed !== undefined ? { baseSeed } : {}),
              ...(titleZh ? { titleZh } : {}),
            };
          } else {
            if (!isValidSweepAxisKind(args.xAxisKind)) {
              return {
                ok: false,
                action: 'plan_xy_grid',
                summaryZh:
                  'plan_xy_grid 需要提供合法的 xAxisKind（seed/steps/cfg/denoise/lora_strength/controlnet_strength/prompt_variant/tier）。',
              };
            }
            const xValues = Array.isArray(args.xValues)
              ? args.xValues.filter(
                  (v): v is number | string => typeof v === 'number' || typeof v === 'string',
                )
              : [];
            const xAxis: SweepAxisSpec = {
              kind: args.xAxisKind,
              values: xValues,
              ...(typeof args.xTargetBlockId === 'string' && args.xTargetBlockId.trim()
                ? { targetBlockId: args.xTargetBlockId.trim() }
                : {}),
              ...(args.xPromptVariantMode === 'append_suffix' ||
              args.xPromptVariantMode === 'replace_segment'
                ? { promptVariantMode: args.xPromptVariantMode }
                : {}),
              ...(typeof args.xPromptReplaceTarget === 'string' && args.xPromptReplaceTarget.trim()
                ? { promptReplaceTarget: args.xPromptReplaceTarget.trim() }
                : {}),
            };

            let yAxis: SweepAxisSpec | undefined;
            if (args.yAxisKind !== undefined && args.yAxisKind !== null && args.yAxisKind !== '') {
              if (!isValidSweepAxisKind(args.yAxisKind)) {
                return {
                  ok: false,
                  action: 'plan_xy_grid',
                  summaryZh: `非法的 yAxisKind：${String(args.yAxisKind)}。`,
                };
              }
              const yValues = Array.isArray(args.yValues)
                ? args.yValues.filter(
                    (v): v is number | string => typeof v === 'number' || typeof v === 'string',
                  )
                : [];
              if (yValues.length > 0) {
                yAxis = {
                  kind: args.yAxisKind,
                  values: yValues,
                  ...(typeof args.yTargetBlockId === 'string' && args.yTargetBlockId.trim()
                    ? { targetBlockId: args.yTargetBlockId.trim() }
                    : {}),
                  ...(args.yPromptVariantMode === 'append_suffix' ||
                  args.yPromptVariantMode === 'replace_segment'
                    ? { promptVariantMode: args.yPromptVariantMode }
                    : {}),
                  ...(typeof args.yPromptReplaceTarget === 'string' &&
                  args.yPromptReplaceTarget.trim()
                    ? { promptReplaceTarget: args.yPromptReplaceTarget.trim() }
                    : {}),
                };
              }
            }

            planReq = {
              mode: 'xy_grid',
              xAxis,
              ...(yAxis ? { yAxis } : {}),
              targetQueue,
              generatePoster,
              ...(baseSeed !== undefined ? { baseSeed } : {}),
              ...(titleZh ? { titleZh } : {}),
            };
          }

          const workspace = controller.getWorkspace();
          // §12.3: Non-silent generation gate — in `review_first`, NEVER enqueue any job!
          if (workspace.gateMode === 'review_first') {
            const drafted = await manager.createDraft({
              request: planReq,
              baseWorkspace: workspace,
              origin: 'agent_tool',
            });
            throwIfAborted(runCtx.signal);
            if (!drafted.ok || !drafted.sweep) {
              return {
                ok: false,
                action,
                status: 'blocked_by_guardrails',
                blockedCellIndices: drafted.preview.blockedCellIndices,
                totalCells: drafted.preview.totalCells,
                rows: drafted.preview.rows,
                cols: drafted.preview.cols,
                summaryZh: drafted.preview.summaryZh,
              };
            }
            return {
              ok: true,
              action,
              status: 'awaiting_user_approval',
              sweepStatus: drafted.sweep.status,
              requiresManualApproval: true,
              sweepId: drafted.sweep.sweepId,
              mode: drafted.sweep.mode,
              rows: drafted.sweep.rows,
              cols: drafted.sweep.cols,
              totalCells: drafted.sweep.totalCells,
              succeededCount: 0,
              summaryZh: `已通过全格静态红线预检并创建「${drafted.sweep.titleZh}」草案（共 ${drafted.sweep.totalCells} 格 · 严格 batch_size=1 串行）。当前处于「先审积木再跑」模式，0 任务入队，请用户在工坊面板人工确认后启动。`,
            };
          }

          // Canvas is explicitly in `auto_run` mode
          const started = await manager.startSweep({
            request: planReq,
            baseWorkspace: workspace,
            userApproved: true,
            origin: 'agent_tool',
          });
          throwIfAborted(runCtx.signal);
          if (!started.accepted) {
            if (started.status === 'draft_awaiting_approval') {
              return {
                ok: true,
                action,
                status: 'awaiting_user_approval',
                sweepStatus: started.sweep.status,
                requiresManualApproval: true,
                sweepId: started.sweep.sweepId,
                mode: started.sweep.mode,
                rows: started.sweep.rows,
                cols: started.sweep.cols,
                totalCells: started.sweep.totalCells,
                succeededCount: 0,
                summaryZh: `已创建批次草案「${started.sweep.titleZh}」（${started.sweep.totalCells} 格），等待用户人工确认。`,
              };
            }
            return {
              ok: false,
              action,
              status: 'blocked_by_guardrails',
              blockedCellIndices: started.preview.blockedCellIndices,
              totalCells: started.preview.totalCells,
              rows: started.preview.rows,
              cols: started.preview.cols,
              summaryZh: started.errorZh,
            };
          }

          return {
            ok: true,
            action,
            status: 'running',
            sweepStatus: started.sweep.status,
            requiresManualApproval: false,
            sweepId: started.sweep.sweepId,
            mode: started.sweep.mode,
            rows: started.sweep.rows,
            cols: started.sweep.cols,
            totalCells: started.sweep.totalCells,
            succeededCount: 0,
            summaryZh: `已启动串行批次「${started.sweep.titleZh}」（共 ${started.sweep.totalCells} 格 · 严格 batch_size=1 / concurrency=1，目标通道：${targetQueue === 'idle' ? '闲时队列' : '立即串行'}）。`,
          };
        }

        return {
          ok: false,
          action,
          summaryZh: `不支持的批次操作 action="${action}"。`,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        if (err instanceof SweepPlanError || err instanceof BatchSweepError) {
          return {
            ok: false,
            action,
            status: 'blocked_by_guardrails',
            summaryZh: err.message,
          };
        }
        return {
          ok: false,
          action,
          summaryZh: err instanceof Error ? err.message : '串行批次操作异常',
        };
      }
    },
  };

  return { batchSweepTool };
}
