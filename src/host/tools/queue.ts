import { HARDWARE_TIER_PRESETS, isHardwareTierId, stripDiagnosticEmoji } from '../../compiler/index.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import type { QueueJobRecord } from '../../shared/index.js';
import { SameSeedForbiddenError, type QueueLane } from '../queue-scheduler.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  getOrderedActiveChain,
  sanitizeAngleBracketsForToolText,
  bytesToMbText,
  probeBackendTruth,
  formatBackendTruthLine,
  serializeJobSummary,
  serializeOffer,
  serializeIdleState,
  waitForJobSettlement,
} from './common.js';

export function createQueueTools(controller: HostToolsController) {
  const generateSubmitTool: ToolDefinition = {
    name: 'comfy_generate_submit',
    description:
      'Request image generation for the current Scratch workspace. In review_first mode (default), NEVER executes silently — highlights blocks and returns awaiting_user_approval. Only enqueues when the user explicitly switched the top bar to auto_run and all RX 9070 XT redlines pass.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['submit_sketch_frame'], description: 'Suggest that the user approves a local sketch preview; never submits a frame.' },
        targetQueue: {
          type: 'string',
          enum: ['normal', 'idle'],
          description: 'Queue lane: normal (immediate serial concurrency=1) or idle (away-from-PC queue).',
        },
        seedOverride: {
          type: 'integer',
          description: 'Optional deterministic seed override.',
        },
        waitForCompletion: {
          type: 'boolean',
          description: 'When auto_run enqueues a normal job, wait until completion to return output image URLs.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          accepted: { type: 'boolean' },
          status: { type: 'string' },
          gateMode: { type: 'string' },
          messageZh: { type: 'string' },
          job: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          diagnostics: { type: 'array', items: { type: 'object' } },
        },
        required: ['ok', 'accepted', 'status', 'gateMode', 'messageZh', 'job', 'diagnostics'],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const job = value.job ? asRecord(value.job) : null;
        const lines = [
          `Generate Submit Status: ${String(value.status ?? '')} (gateMode=${String(value.gateMode ?? '')})`,
          String(value.messageZh ?? ''),
        ];
        if (job) {
          lines.push(
            `Job ${String(job.jobId ?? '')} | Arch: ${String(job.arch ?? '')} | Tier: ${String(job.tier ?? '')} | Seed: ${String(job.seed ?? '')} | Status: ${String(job.status ?? '')}`,
          );
          if (Array.isArray(job.outputImageUrls) && job.outputImageUrls.length > 0) {
            lines.push(`Outputs: ${(job.outputImageUrls as string[]).join(', ')}`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const job = value.job ? asRecord(value.job) : null;
        return {
          toolKind: 'generate_submit',
          accepted: value.accepted === true,
          status: value.status ?? 'awaiting_user_approval',
          gateMode: value.gateMode ?? 'review_first',
          messageZh: value.messageZh ?? '',
          jobId: job?.jobId ?? null,
          arch: job?.arch ?? null,
          tier: job?.tier ?? null,
          seed: job?.seed ?? null,
          progressStep: job?.progressStep ?? 0,
          totalSteps: job?.totalSteps ?? 0,
          outputImageUrls: Array.isArray(job?.outputImageUrls) ? job.outputImageUrls : [],
          diagnosticsCount: Array.isArray(value.diagnostics) ? value.diagnostics.length : 0,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const workspace = controller.getWorkspace();
      if (args.action !== undefined) {
        return { ok: args.action === 'submit_sketch_frame', accepted: false, status: 'awaiting_user_approval',
          gateMode: workspace.gateMode, messageZh: '草图帧须由用户在本机工作台确认，不由代理入队。', job: null, diagnostics: [] };
      }
      const targetQueue: QueueLane = args.targetQueue === 'idle' ? 'idle' : 'normal';
      const seedOverride =
        typeof args.seedOverride === 'number' && Number.isFinite(args.seedOverride)
          ? Math.max(1, Math.trunc(Math.abs(args.seedOverride)))
          : undefined;

      // Hardcoded userApproved: false — Agent Tools are NEVER allowed to bypass review_first!
      const result = controller.queueScheduler.submitWorkspace({
        workspace,
        targetQueue,
        userApproved: false,
        ...(seedOverride !== undefined ? { seedOverride } : {}),
      });

      const diagnostics = result.compiled.diagnostics.map((d) => ({
        code: d.code,
        severity: d.severity,
        blockId: d.blockId ?? null,
        messageZh: stripDiagnosticEmoji(d.messageZh),
      }));

      if (!result.accepted) {
        if (result.status === 'awaiting_user_approval') {
          const chainIds = getOrderedActiveChain(workspace).map((b) => b.id);
          controller.setWorkspace(workspace, {
            source: 'agent_approval_request',
            changedBlockIds: chainIds,
            actionSummaryZh: '当前为「先审积木再跑」安全模式，请审阅高亮积木后手动点击「▶ 生成」',
            awaitingUserApproval: true,
          });
          return {
            ok: true,
            accepted: false,
            status: 'awaiting_user_approval',
            gateMode: workspace.gateMode,
            messageZh:
              '已按安全铁律暂停提交：当前处于「先审积木再跑」模式，已在画布高亮待审积木，请用户确认后点击「▶ 生成」。',
            job: null,
            diagnostics,
          };
        }

        return {
          ok: false,
          accepted: false,
          status: 'blocked_by_guardrails',
          gateMode: workspace.gateMode,
          messageZh: stripDiagnosticEmoji(result.compiled.summaryZh),
          job: null,
          diagnostics,
        };
      }

      let finalJob: QueueJobRecord = result.job;
      if (args.waitForCompletion === true && targetQueue === 'normal') {
        finalJob = await waitForJobSettlement(
          controller.queueScheduler,
          result.job.jobId,
          exec.signal,
          600_000,
        );
      }

      return {
        ok: finalJob.status !== 'failed' && finalJob.status !== 'deadlocked_terminated',
        accepted: true,
        status: finalJob.status,
        gateMode: workspace.gateMode,
        messageZh:
          finalJob.status === 'succeeded'
            ? `生图完成（Seed #${finalJob.seed}，已产出 ${finalJob.outputImageUrls.length} 张成图）`
            : targetQueue === 'idle'
              ? `已加入「离开电脑 · 闲时队列」（任务 ${finalJob.jobId}，Seed #${finalJob.seed}）`
              : `已进入串行队列执行（任务 ${finalJob.jobId}，Seed #${finalJob.seed}）`,
        job: serializeJobSummary(finalJob),
        diagnostics,
      };
    },
  };

  const queueControlTool: ToolDefinition = {
    name: 'comfy_queue_control',
    description:
      'Inspect serial queue and Watchdog status, trigger manual VRAM Auto-Purge (POST /free), toggle away-from-PC idle queue mode, cancel a job, or execute "换新 Seed 降档重试" after a silent deadlock (strictly forbids same Seed).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'purge_vram', 'set_idle_mode', 'cancel_job', 'retry_deadlock'],
          description: 'Queue or Watchdog control action.',
        },
        jobId: {
          type: 'string',
          description: 'Target job ID for cancel_job or retry_deadlock.',
        },
        seed: {
          type: 'integer',
          description: 'Optional replacement seed for retry_deadlock (cannot match forbidden deadlocked seed).',
        },
        tier: {
          type: 'string',
          enum: ['safe_720p', 'balanced_864p', 'high_1080p'],
          description: 'Optional target hardware tier for retry_deadlock (defaults to one tier safer).',
        },
        awayModeEnabled: {
          type: 'boolean',
          description: 'Enable or disable away-from-PC idle queue mode.',
        },
        pauseOnUserReturn: {
          type: 'boolean',
          description: 'Pause subsequent idle queue items when user returns.',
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
          backendState: { type: 'string' },
          backendInfo: { type: 'object' },
          queueDepth: { type: 'integer' },
          idleQueueDepth: { type: 'integer' },
          purgeCount: { type: 'integer' },
          purgeAudit: { type: 'object' },
          purgeResult: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          idleState: { type: 'object' },
          jobs: { type: 'array', items: { type: 'object' } },
          recoveryOffers: { type: 'array', items: { type: 'object' } },
          retriedJob: { oneOf: [{ type: 'object' }, { type: 'null' }] },
          status: { type: 'string' },
          awaitingUserApproval: { type: 'boolean' },
        },
        required: [
          'ok',
          'action',
          'messageZh',
          'backendState',
          'queueDepth',
          'idleQueueDepth',
          'purgeCount',
          'idleState',
          'jobs',
          'recoveryOffers',
          'retriedJob',
        ],
      },
      render(_args, rawValue): ContentBlock[] {
        const value = asRecord(rawValue);
        const audit = asRecord(value.purgeAudit);
        const manualCount = Number(audit.manualPurgeCount ?? 0);
        const autoCount = Number(audit.autoPurgeCount ?? 0);
        const lastReason =
          typeof audit.lastPurgeReason === 'string' && audit.lastPurgeReason
            ? audit.lastPurgeReason
            : 'none';
        const lastReclaimedText = bytesToMbText(
          audit.lastPurgeReclaimedVramBytes as number | null | undefined,
        );
        const lines = [
          `Queue Control (${String(value.action ?? '')}): ${sanitizeAngleBracketsForToolText(String(value.messageZh ?? ''))}`,
          `Backend: ${formatBackendTruthLine(value.backendInfo, String(value.backendState ?? ''))} | Queue: ${String(value.queueDepth ?? 0)} | Idle: ${String(value.idleQueueDepth ?? 0)}`,
          `Purges: total=${String(value.purgeCount ?? 0)} (manual=${manualCount}, auto_idle=${autoCount}, lastReason=${lastReason}${lastReclaimedText ? `, lastReclaimedVram=${lastReclaimedText}` : ''})`,
        ];
        return [
          {
            type: 'text',
            text: lines.join('\n'),
          },
        ];
      },
      presentationMeta(_args, rawValue) {
        const value = asRecord(rawValue);
        const retried = value.retriedJob ? asRecord(value.retriedJob) : null;
        return {
          toolKind: 'queue_control',
          action: value.action ?? 'status',
          ok: value.ok === true,
          messageZh: value.messageZh ?? '',
          backendState: value.backendState ?? 'cold_stopped',
          queueDepth: value.queueDepth ?? 0,
          idleQueueDepth: value.idleQueueDepth ?? 0,
          recoveryOfferCount: Array.isArray(value.recoveryOffers) ? value.recoveryOffers.length : 0,
          retriedSeed: retried?.seed ?? null,
          retriedTier: retried?.tier ?? null,
        };
      },
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec: ToolRunContext) {
      throwIfAborted(exec.signal);
      const args = asRecord(rawArgs);
      const action = String(args.action ?? 'status');
      let ok = true;
      let messageZh = '已读取队列与 Watchdog 状态';
      let retriedJob: ReturnType<typeof serializeJobSummary> | null = null;
      let purgeResultRecord: Record<string, unknown> | null = null;
      let status: string | undefined;
      let awaitingUserApproval = false;

      if (action === 'purge_vram') {
        const purge = await controller.queueScheduler.purgeNow('manual');
        throwIfAborted(exec.signal);
        purgeResultRecord = { ...purge };
        if (purge.skippedColdBackend) {
          messageZh = '后端当前未启动（0MB 显存占用），无需卸载模型（释放 0.0 MB）';
        } else {
          const beforeMb = bytesToMbText(purge.vramFreeBeforeBytes);
          const afterMb = bytesToMbText(purge.vramFreeAfterBytes);
          const reclaimedMb = bytesToMbText(purge.reclaimedVramBytes);
          const pfReclaimedMb = bytesToMbText(purge.reclaimedPagefileBytes);
          const telemetryDetail =
            beforeMb && afterMb && reclaimedMb
              ? `显存空闲 ${beforeMb} -> ${afterMb}（释放 +${reclaimedMb}${pfReclaimedMb ? `，页文件释放 +${pfReclaimedMb}` : ''}）`
              : '后端未返回 /system_stats 显存字节统计';
          messageZh = `已执行 POST /free 释放显存与页文件缓存：${telemetryDetail}（累计 ${purge.purgeCount} 次：手动 ${purge.manualPurgeCount ?? 1} / 自动闲置 ${purge.autoPurgeCount ?? 0}）`;
        }
      } else if (action === 'set_idle_mode') {
        const updated = controller.queueScheduler.updateIdlePolicy({
          ...(typeof args.awayModeEnabled === 'boolean'
            ? { awayModeEnabled: args.awayModeEnabled }
            : {}),
          ...(typeof args.pauseOnUserReturn === 'boolean'
            ? { pauseOnUserReturn: args.pauseOnUserReturn }
            : {}),
        });
        messageZh = updated.awayModeEnabled
          ? '已开启「离开电脑 · 闲时队列」模式'
          : '已关闭「离开电脑 · 闲时队列」模式';
      } else if (action === 'cancel_job') {
        const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
        if (!jobId) {
          ok = false;
          messageZh = '取消任务失败：必须提供 jobId';
        } else {
          try {
            const cancelled = await controller.queueScheduler.cancelJob(jobId);
            ok = Boolean(cancelled);
            messageZh = cancelled ? `已取消任务 ${jobId}` : `未找到可取消的任务 ${jobId}`;
          } catch (err) {
            ok = false;
            messageZh = err instanceof Error ? err.message : `取消任务 ${jobId} 失败`;
          }
        }
      } else if (action === 'retry_deadlock') {
        const offers = controller.queueScheduler.getRecoveryOffersSnapshot();
        const jobId =
          typeof args.jobId === 'string' && args.jobId.trim()
            ? args.jobId.trim()
            : offers[0]?.jobId ?? '';
        if (!jobId) {
          ok = false;
          messageZh = '当前没有处于静默死锁待恢复状态的任务';
        } else {
          try {
            const currentWorkspace = controller.getWorkspace();
            // R1-08: Agent Tool NEVER hardcodes userApproved=true; must obey current canvas gateMode!
            const retryRes = controller.queueScheduler.retryDeadlockedJob(jobId, {
              ...(typeof args.seed === 'number' && Number.isFinite(args.seed)
                ? { seed: args.seed }
                : {}),
              ...(isHardwareTierId(args.tier) ? { tier: args.tier } : {}),
              currentGateMode: currentWorkspace.gateMode,
              userApproved: false,
            });
            if (retryRes.accepted) {
              status = 'enqueued';
              retriedJob = serializeJobSummary(retryRes.job);
              messageZh = `已使用新 Seed #${retryRes.job.seed}（${HARDWARE_TIER_PRESETS[retryRes.job.tier].labelZh}）重新安全入队`;
            } else if (retryRes.status === 'awaiting_user_approval') {
              ok = true;
              status = 'awaiting_user_approval';
              awaitingUserApproval = true;
              const previewWorkspace = retryRes.preparedWorkspace ?? currentWorkspace;
              const chainIds = getOrderedActiveChain(previewWorkspace).map((b) => b.id);
              controller.setWorkspace(previewWorkspace, {
                source: 'agent_approval_request',
                changedBlockIds: chainIds,
                actionSummaryZh:
                  '当前画布处于「先审积木再跑」模式：已准备换新 Seed 降档方案，请用户在画布或死锁恢复条亲自点击确认重试',
                awaitingUserApproval: true,
              });
              messageZh =
                '已按安全铁律暂停直接入队：当前处于「先审积木再跑」模式，已在画布准备换新 Seed 降档方案，请用户亲自点击确认后运行。';
            } else {
              ok = false;
              status = retryRes.status;
              messageZh = retryRes.compiled.summaryZh;
            }
          } catch (err) {
            ok = false;
            messageZh =
              err instanceof SameSeedForbiddenError
                ? err.message
                : err instanceof Error
                  ? err.message
                  : '死锁重试失败';
          }
        }
      }

      const backendInfo = await probeBackendTruth(controller, exec.signal);
      const purgeAudit = controller.queueScheduler.getPurgeAuditSnapshot();

      return {
        ok,
        action,
        messageZh,
        ...(status ? { status } : {}),
        ...(awaitingUserApproval ? { awaitingUserApproval: true } : {}),
        backendState: controller.processManager.state,
        backendInfo,
        queueDepth: controller.queueScheduler.getQueueDepth(),
        idleQueueDepth: controller.queueScheduler.getIdleQueueDepth(),
        purgeCount: purgeAudit.purgeCount,
        purgeAudit,
        purgeResult: purgeResultRecord,
        idleState: serializeIdleState(controller.queueScheduler.getIdlePolicyState()),
        jobs: controller.queueScheduler.getJobsSnapshot().slice(0, 12).map(serializeJobSummary),
        recoveryOffers: controller.queueScheduler
          .getRecoveryOffersSnapshot()
          .map(serializeOffer),
        retriedJob,
      };
    },
  };

  return { generateSubmitTool, queueControlTool };
}
