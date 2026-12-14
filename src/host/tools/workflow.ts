import { importCsrecipeJson } from '../../compiler/csrecipe-codec.js';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  canApplySanitizedWorkflow,
  compileWorkspaceAst,
  inspectAndSanitizeWildWorkflow,
} from '../../compiler/index.js';
import type { ContentBlock, ToolDefinition, ToolRunContext } from '../../dsh-ambient.js';
import {
  ALLOWED_WORKFLOW_FILE_EXTENSIONS,
  FileExtensionNotAllowedError,
  FileSizeLimitExceededError,
  MAX_WORKFLOW_IMPORT_BYTES,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
} from '../network-security.js';
import {
  type HostToolsController,
  throwIfAborted,
  asRecord,
  sanitizeAngleBracketsForToolText,
} from './common.js';

export function createWorkflowTools(controller: HostToolsController) {
  const workflowImportTool: ToolDefinition = {
    name: 'comfy_workflow_import',
    description:
      '体检外部野生 ComfyUI .png 成图（解析 tEXt/iTXt/zTXt 元数据）或 .json 工作流（兼容 API 节点图与 UI LiteGraph），检测 RX 9070 XT 16G / 8G 三条崩溃红线（裸 VAEDecode / 256 分块、潜空间二遍 Hires.fix、Krea 2 CFG>1.0）及高危 .ckpt/.pt/.pickle 权重，并可清洗转换为安全 Scratch 积木流推送至画布（严禁静默出图，导入后保持先审再跑模式）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'apply_sanitized'],
          description:
            'inspect=只读体检并推送报告至工作台抽屉；apply_sanitized=执行红线清洗并将安全积木链加载到画布（不自动出图）。',
        },
        workflowJson: {
          type: 'string',
          description: '可选：ComfyUI API JSON 或 UI LiteGraph JSON 文本。',
        },
        filePath: {
          type: 'string',
          description:
            '可选：位于 ComfyUI-Shared 的 input / output / workflows 目录内的 .png 成图或 .json 相对路径。',
        },
        filename: {
          type: 'string',
          description: '可选：展示用源文件名（如 wild_4090_workflow.json）。',
        },
      },
      required: ['action'],
    },
    isConcurrencySafe(rawArgs: unknown): boolean {
      const a = asRecord(rawArgs);
      return (typeof a.action === 'string' ? a.action.trim() : 'inspect') === 'inspect';
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          appliedToCanvas: { type: 'boolean' },
          autoRunExemptBlocked: { type: 'boolean' },
          summaryZh: { type: 'string' },
          report: {
            oneOf: [{ type: 'object' }, { type: 'null' }],
          },
        },
        required: [
          'ok',
          'action',
          'appliedToCanvas',
          'autoRunExemptBlocked',
          'summaryZh',
          'report',
        ],
      },
      render(_args: unknown, rawResult: unknown): ContentBlock[] {
        const r = asRecord(rawResult);
        const lines: string[] = [
          `Workflow Doctor (${String(r.action ?? 'inspect')}): ${sanitizeAngleBracketsForToolText(String(r.summaryZh ?? ''))}`,
        ];
        const rep = asRecord(r.report);
        const ext = asRecord(rep.extracted);
        if (Object.keys(ext).length > 0) {
          lines.push(
            `Arch: ${String(ext.inferredArch ?? 'unknown')} | Tier: ${String(ext.mappedTier ?? 'balanced_864p')} | Redlines Fixed: ${String(rep.redlineInterceptCount ?? 0)} | Unsafe Weights Stripped: ${String(rep.securityInterceptCount ?? 0)}`,
          );
        }
        const findings = Array.isArray(rep.findings) ? rep.findings : [];
        for (const f of findings.slice(0, 5)) {
          const rec = asRecord(f);
          lines.push(
            `- [${String(rec.severity ?? 'INFO')}] ${sanitizeAngleBracketsForToolText(String(rec.titleZh ?? ''))} -> ${sanitizeAngleBracketsForToolText(String(rec.afterActionZh ?? ''))}`,
          );
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(rawArgs: unknown, runCtx: ToolRunContext): Promise<unknown> {
      throwIfAborted(runCtx.signal);
      const args = asRecord(rawArgs);
      const action = args.action === 'apply_sanitized' ? 'apply_sanitized' : 'inspect';
      const rawWorkflowJson = typeof args.workflowJson === 'string' ? args.workflowJson : '';
      const workflowJson = rawWorkflowJson.trim();
      // Only in-process callers can supply a Buffer. The public DSH/MCP schema stays JSON-only.
      const workflowBytes = Buffer.isBuffer(args.workflowBytes) ? args.workflowBytes : undefined;
      const rawFilePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
      const explicitName = typeof args.filename === 'string' ? args.filename.trim() : '';

      try {
        const installedCustomNodeIds = controller.customNodeManager
          ? await controller.customNodeManager.getEnabledNodeIds().catch(() => [])
          : [];
        const inflateZlibBytes = (compressed: Uint8Array, maxOutputBytes: number): Uint8Array =>
          inflateSync(Buffer.from(compressed), { maxOutputLength: maxOutputBytes });
        const inspectWorkflowFn = controller.inspectWorkflow ?? inspectAndSanitizeWildWorkflow;

        const maxWorkflowBytes = Math.max(
          1,
          controller.maxWorkflowImportBytes ?? MAX_WORKFLOW_IMPORT_BYTES,
        );
        let report;
        if (workflowBytes || workflowJson) {
          const size = workflowBytes?.byteLength ?? Buffer.byteLength(rawWorkflowJson, 'utf8');
          if (size > maxWorkflowBytes) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `安全拦截：工作流大小（${size} bytes）超过上限（${maxWorkflowBytes} bytes），已拒绝解析。`,
              report: null,
            };
          }
          report = inspectWorkflowFn(
            workflowBytes
              ? { kind: 'bytes', bytes: workflowBytes, filename: explicitName }
              : { kind: 'json_text', jsonText: rawWorkflowJson, filename: explicitName || 'agent-workflow.json' },
            { installedCustomNodeIds, inflateZlibBytes, decodeRecipe:importCsrecipeJson },
          );
        } else if (rawFilePath) {
          // R2-17: Validate allowed extension (.png/.json) BEFORE opening or reading any file on disk!
          const candidateExt = path.extname(rawFilePath).toLowerCase();
          if (
            !(ALLOWED_WORKFLOW_FILE_EXTENSIONS as readonly string[]).includes(candidateExt)
          ) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `格式校验拦截：工作流体检仅允许读取 .png / .json 文件，已拒绝「${path.basename(rawFilePath)}」（不支持格式 ${candidateExt || '无后缀'}）。`,
              report: null,
            };
          }

          const sharedDir = path.resolve(
            controller.resolveSharedDir
              ? await controller.resolveSharedDir()
              : controller.settings.comfySharedDir,
          );
          const candidatePaths = path.isAbsolute(rawFilePath)
            ? [path.resolve(rawFilePath)]
            : [
                path.resolve(sharedDir, 'input', rawFilePath),
                path.resolve(sharedDir, 'output', rawFilePath),
                path.resolve(sharedDir, 'workflows', rawFilePath),
                path.resolve(sharedDir, rawFilePath),
              ];
          let loadedBytes: Buffer | null = null;
          let resolvedName = explicitName || path.basename(rawFilePath);
          for (const candidate of candidatePaths) {
            try {
              // R2-07 & R2-17: Validate against single trusted sharedDir with extension + bounded size check on handle!
              const found = await readFileWithinRealRoot(sharedDir, candidate, {
                maxBytes: maxWorkflowBytes,
                allowedExtensions: ALLOWED_WORKFLOW_FILE_EXTENSIONS,
              });
              if (found) {
                loadedBytes = found.bytes;
                resolvedName = explicitName || path.basename(found.realPath);
                break;
              }
            } catch (err) {
              if (err instanceof PathBoundaryViolationError) {
                continue;
              }
              if (
                err instanceof FileSizeLimitExceededError ||
                err instanceof FileExtensionNotAllowedError
              ) {
                return {
                  ok: false,
                  action,
                  appliedToCanvas: false,
                  autoRunExemptBlocked: true,
                  summaryZh: `安全拦截（大小/格式超限）：${err.message}`,
                  report: null,
                };
              }
              throw err;
            }
          }
          if (!loadedBytes) {
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: `安全边界或文件不存在：仅允许读取 ComfyUI-Shared 目录内的 .png/.json 文件（未找到 ${rawFilePath}）。`,
              report: null,
            };
          }
          report = inspectWorkflowFn(
            { kind: 'bytes', bytes: loadedBytes, filename: resolvedName },
            { installedCustomNodeIds, inflateZlibBytes, decodeRecipe:importCsrecipeJson },
          );
        } else {
          return {
            ok: false,
            action,
            appliedToCanvas: false,
            autoRunExemptBlocked: true,
            summaryZh: '请提供 workflowJson 文本或位于 ComfyUI-Shared 内的 filePath（.png/.json）。',
            report: null,
          };
        }

        throwIfAborted(runCtx.signal);

        let appliedToCanvas = false;
        if (action === 'apply_sanitized') {
          const candidateWs = { ...report.sanitizedWorkspace, gateMode: 'review_first' as const };
          const candidateCompiled = compileWorkspaceAst(candidateWs, { installedCustomNodeIds });
          const applyDecision = canApplySanitizedWorkflow(report, candidateCompiled);
          if (!applyDecision.allowed) {
            controller.broadcastSse('workflow_inspected', {
              report,
              origin: 'agent_tool',
              appliedToCanvas: false,
            });
            return {
              ok: false,
              action,
              appliedToCanvas: false,
              autoRunExemptBlocked: true,
              summaryZh: applyDecision.reasonZh,
              report,
            };
          }
          controller.broadcastSse('workflow_inspected', {
            report,
            origin: 'agent_tool',
            appliedToCanvas: true,
          });
          controller.setWorkspace(candidateWs, {
            source: 'agent_tool',
            actionSummaryZh: report.headlineZh,
            awaitingUserApproval: true,
            forceReviewFirst: true,
          });
          appliedToCanvas = true;
        } else {
          controller.broadcastSse('workflow_inspected', {
            report,
            origin: 'agent_tool',
            appliedToCanvas: false,
          });
        }

        return {
          ok: true,
          action,
          appliedToCanvas,
          autoRunExemptBlocked: true,
          summaryZh: appliedToCanvas
            ? `${report.headlineZh}（已加载至积木画布并保持「先审积木再跑」门禁，请用户核对后点击生成）。`
            : `${report.headlineZh}（体检报告已同步至工作台「工作流体检」抽屉）。`,
          report,
        };
      } catch (err) {
        if (runCtx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return {
          ok: false,
          action,
          appliedToCanvas: false,
          autoRunExemptBlocked: true,
          summaryZh: err instanceof Error ? err.message : '工作流体检异常',
          report: null,
        };
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 10. comfy_gallery_manage (T015 Persistent Artwork Gallery Management)
  // ---------------------------------------------------------------------------
  return { workflowImportTool };
}
