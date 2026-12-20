import { existsSync } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ALLOWED_WORKFLOW_FILE_EXTENSIONS,
  MAX_WORKFLOW_IMPORT_BYTES,
  PLUGIN_VERSION,
} from '../../host/index.js';
import type { HostCapabilities, WorkflowInspectionReport } from '../../shared/index.js';
import { MCP_CONTENT_LIMIT } from '../../host/tools/presets.js';
import { jsonSchemaObjectToZod } from './json-schema-to-zod.js';
import {
  startLocalStudioServer,
  type LocalStudioServerInstance,
  type LocalStudioServerOptions,
} from './local-studio-server.js';

import { createWindowLauncher, type WindowLauncher } from '../standalone/window.js';

const UI_EXTENSION = 'io.modelcontextprotocol/ui';

class StudioMcpServer extends McpServer {
  uiDeclared = false;

  // The pinned SDK strips unknown fields such as extensions from InitializeRequest.
  override async connect(transport: Parameters<McpServer['connect']>[0]) {
    const previous = transport.onmessage;
    transport.onmessage = (message, extra) => {
      if ('method' in message && message.method === 'initialize') {
        const caps = asPlainObject(message.params?.capabilities);
        this.uiDeclared = !!asPlainObject(caps?.extensions)?.[UI_EXTENSION];
      }
      previous?.(message, extra);
    };
    await super.connect(transport);
  }
}

export const AGY_UI_RESOURCE_URI = 'ui://comfy-scratch/app.html';
export const AGY_UI_MIME_TYPE = RESOURCE_MIME_TYPE;
export const AGY_OPEN_TOOL_NAME = 'open_comfy_scratch';
export const MAX_AGY_APP_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_STRUCTURED_CONTENT_BYTES = MCP_CONTENT_LIMIT;

export const AGY_INITIAL_VIEW_VALUES = [
  'studio',
  'gallery',
  'lora',
  'train',
  'env',
  'settings',
  'workflow',
  'sweep',
] as const;

export type AgyInitialView = (typeof AGY_INITIAL_VIEW_VALUES)[number];

export interface AgyLoadedRecipeNotice {
  readonly ok: boolean;
  readonly filename: string;
  readonly recipePath: string;
  readonly appliedToCanvas: boolean;
  readonly summaryZh: string;
  readonly redlineInterceptCount?: number;
  readonly securityInterceptCount?: number;
}

export interface AgyOpenToolStructuredPayload {
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly surfaceHint: 'auto' | 'aux_pane' | 'global';
  readonly capabilities: HostCapabilities;
  readonly initialView: AgyInitialView;
  readonly workspaceSummary: {
    readonly workspaceId: string;
    readonly title: string;
    readonly arch: string;
    readonly tier: string;
    readonly gateMode: string;
    readonly simulatorMode: string;
    readonly gpuLabel: string;
  };
  readonly loadedRecipe?: AgyLoadedRecipeNotice;
  readonly loadedPreset?: { readonly ok: boolean; readonly summaryZh: string };
}

export interface AgyMcpAppServerOptions extends LocalStudioServerOptions {
  readonly launchCompanionWindow?: WindowLauncher;
  /** Absolute path to the built single-file `ui/app.html` (overridden by `COMFY_SCRATCH_APP_HTML` env). */
  readonly appHtmlPath: string;
  /** Optional pre-started `LocalStudioServerInstance` (primarily for tests). */
  readonly existingLocalServer?: LocalStudioServerInstance;
}

export interface AgyMcpAppServerInstance {
  readonly mcpServer: McpServer;
  readonly localServer: LocalStudioServerInstance;
  readonly resourceUri: string;
  readAppHtml(): Promise<string>;
  close(): Promise<void>;
}

const CONTROL_CHAR_RE = /[\r\n\0]/;
const UNC_OR_DEVICE_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])|(?:^|^[a-z]:|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:$|[.\\/:])/i;

async function readRecipeFileSafely(
  rawRecipePath: string,
  maxBytes = MAX_WORKFLOW_IMPORT_BYTES,
): Promise<
  | { readonly ok: true; readonly bytes: Buffer; readonly filename: string; readonly realPath: string }
  | { readonly ok: false; readonly errorZh: string }
> {
  const trimmed = rawRecipePath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, errorZh: '配方文件路径包含非法字符或为空。' };
  }
  if (UNC_OR_DEVICE_RE.test(trimmed)) {
    return { ok: false, errorZh: '配方只允许本地文件，已拒绝 UNC 路径或 Windows 设备名。' };
  }

  const ext = path.extname(trimmed).toLowerCase();
  if (!(ALLOWED_WORKFLOW_FILE_EXTENSIONS as readonly string[]).includes(ext)) {
    return {
      ok: false,
      errorZh: '仅允许载入 .json 积木配方或 .png ComfyUI 原图。',
    };
  }

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(path.resolve(trimmed));
  } catch {
    return { ok: false, errorZh: '未找到配方文件。' };
  }

  if (UNC_OR_DEVICE_RE.test(canonicalPath)) {
    return { ok: false, errorZh: '配方目标指向 UNC 路径或 Windows 设备，已拒绝载入。' };
  }
  const canonicalExt = path.extname(canonicalPath).toLowerCase();
  if (!(ALLOWED_WORKFLOW_FILE_EXTENSIONS as readonly string[]).includes(canonicalExt)) {
    return {
      ok: false,
      errorZh: `目标文件实际扩展名不受支持（${canonicalExt || '无后缀'}），已拒绝载入。`,
    };
  }

  const handle = await open(canonicalPath, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      return { ok: false, errorZh: '目标路径不是普通文件，已拒绝载入。' };
    }
    if (st.size <= 0) {
      return { ok: false, errorZh: '配方文件为空。' };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        errorZh: `配方文件体积（${st.size} bytes）超过安全上限（${maxBytes} bytes），已拒绝载入。`,
      };
    }
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buf, 0, st.size, 0);
    return {
      ok: true,
      bytes: buf.subarray(0, bytesRead),
      filename: path.basename(canonicalPath),
      realPath: canonicalPath,
    };
  } finally {
    await handle.close();
  }
}

async function loadRecipe(
  server: LocalStudioServerInstance,
  requestedPath: string,
  signal: AbortSignal,
): Promise<AgyLoadedRecipeNotice> {
  const file = await readRecipeFileSafely(requestedPath);
  const importTool = server.tools.find((t) => t.name === 'comfy_workflow_import');
  if (!file.ok || !importTool) {
    return {
      ok: false,
      filename: file.ok ? file.filename : '',
      recipePath: '',
      appliedToCanvas: false,
      summaryZh: file.ok ? '工作流导入工具未就绪。' : file.errorZh,
    };
  }

  // Pass the original bytes through the same inspector, compile gate and SSE path as DSH.
  const result = (await importTool.execute(
    { action: 'apply_sanitized', workflowBytes: file.bytes, filename: file.filename },
    { signal },
  )) as {
    ok: boolean;
    appliedToCanvas: boolean;
    summaryZh: string;
    report: WorkflowInspectionReport | null;
  };
  const { report } = result;
  const summary = [result.summaryZh];
  if (report) {
    summary.push(`红线拦截 ${report.redlineInterceptCount} 项，安全拦截 ${report.securityInterceptCount} 项。`);
    const actions = new Set(report.findings
      .filter((finding) => finding.severity === 'CRITICAL_REDLINE' || finding.severity === 'SECURITY_BLOCK')
      .map((finding) => finding.afterActionZh));
    summary.push(...[...actions].slice(0, 5));
  }
  return {
    ok: result.ok,
    filename: file.filename,
    recipePath: file.realPath,
    appliedToCanvas: result.appliedToCanvas,
    summaryZh: summary.join(' ').slice(0, 640),
    redlineInterceptCount: report?.redlineInterceptCount,
    securityInterceptCount: report?.securityInterceptCount,
  };
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function pickBoundedStructuredContent(value: unknown): Record<string, unknown> | undefined {
  const obj = asPlainObject(value);
  if (!obj) return undefined;
  if (Buffer.byteLength(JSON.stringify(obj)) <= MAX_STRUCTURED_CONTENT_BYTES) return obj;

  // Keep the complete top-level shape. Tool outputs use arrays, nullable objects
  // and scalars for required fields, even when their payload cannot fit inline.
  const compact: Record<string, unknown> = { truncatedForMcpBudget: true };
  for (const [key, item] of Object.entries(obj)) {
    compact[key] = Array.isArray(item) ? [] :
      item !== null && typeof item === 'object' ? {} :
      typeof item === 'string' ? item.slice(0, 1024) : item;
  }
  return compact;
}

function normalizeRenderedTextContent(
  blocks: readonly { readonly type: string; readonly text?: string }[],
  fallbackValue: unknown,
  redact: (value: string) => string,
): CallToolResult['content'] {
  const textBlocks: Array<{ type: 'text'; text: string }> = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      textBlocks.push({ type: 'text', text: redact(block.text) });
    }
  }
  if (textBlocks.length > 0) {
    return textBlocks;
  }
  try {
    return [{ type: 'text', text: redact(JSON.stringify(fallbackValue ?? { ok: true })) }];
  } catch {
    return [{ type: 'text', text: 'ok' }];
  }
}

function buildFallbackMissingHtml(htmlPath: string): string {
  const escaped = htmlPath.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>Comfy 积木工坊</title></head><body style="font-family:system-ui,sans-serif;padding:24px;"><h2>Comfy 积木工坊 UI 资源尚未构建</h2><p>未找到单文件界面：<code>${escaped}</code>。请先运行 <code>npm run build:agy</code> 后重新打开面板。</p></body></html>`;
}

/**
 * Creates the Antigravity MCP App server (T021-B):
 * - Starts an authenticated `127.0.0.1:0` `LocalStudioServer` bridging the full `mountComfyScratchHost` core;
 * - Registers `ui://comfy-scratch/app.html` (`text/html;profile=mcp-app`) with strict CSP whitelisting ONLY
 *   the ephemeral loopback origin for `connectDomains` and `resourceDomains`;
 * - Registers `open_comfy_scratch` with `aux_pane` + `global` entrypoints, zero-argument `{}` boot support,
 *   optional `recipePath` sanitized import (preserving `review_first` gate), and compact `< 8 KB` structured payload;
 * - Registers all 11 Comfy Scratch Agent Tools transparently with `AbortSignal` propagation and intact safety gates.
 */
export async function createAgyMcpAppServer(
  options: AgyMcpAppServerOptions,
): Promise<AgyMcpAppServerInstance> {
  const localServer =
    options.existingLocalServer ?? (await startLocalStudioServer(options));

  const redact = (value: string): string => {
    const { civitaiApiKey, hfToken, cloudTrainerApiKey } = localServer.mounted.settings;
    let text = value.replace(/(https?:\/\/)[^\s/?#]*@/gi, '$1***@');
    for (const secret of [localServer.authToken, civitaiApiKey, hfToken, cloudTrainerApiKey]) {
      if (secret) text = text.replaceAll(secret, '***');
    }
    return text;
  };

  let resourceRead = false;
  const launch = options.launchCompanionWindow ?? createWindowLauncher(options.dataDir);
  const mcpServer = new StudioMcpServer({
    name: 'comfy-scratch',
    version: PLUGIN_VERSION,
  });

  const resourceUiMeta = {
    prefersBorder: false,
    csp: {
      connectDomains: [localServer.origin],
      resourceDomains: [localServer.origin],
    },
  };

  const readAppHtml = async (): Promise<string> => {
    const resolvedPath = process.env.COMFY_SCRATCH_APP_HTML?.trim() || options.appHtmlPath;
    if (!existsSync(resolvedPath)) {
      return buildFallbackMissingHtml(resolvedPath);
    }
    const html = await readFile(resolvedPath, 'utf8');
    const byteLen = Buffer.byteLength(html, 'utf8');
    if (byteLen > MAX_AGY_APP_HTML_BYTES) {
      throw new Error(
        `MCP App HTML (${byteLen} bytes) exceeds 10 MiB specification ceiling (${MAX_AGY_APP_HTML_BYTES} bytes).`,
      );
    }
    return html;
  };

  registerAppResource(
    mcpServer,
    'Comfy 积木工坊 UI',
    AGY_UI_RESOURCE_URI,
    {
      description:
        'Comfy 积木工坊（Comfy Scratch Studio）单文件 React 类 Scratch 工作台，内置 Krea 2 / Illustrious 双架构编译护栏、实时去噪舞台、作品画廊与手绘局部重绘涂抹板。',
      mimeType: AGY_UI_MIME_TYPE,
      _meta: {
        ui: resourceUiMeta,
      },
    },
    async () => {
      const html = await readAppHtml();
      resourceRead = true;
      return {
        contents: [
          {
            uri: AGY_UI_RESOURCE_URI,
            mimeType: AGY_UI_MIME_TYPE,
            text: html,
            _meta: {
              ui: resourceUiMeta,
            },
          },
        ],
      };
    },
  );

  // 1. Primary MCP App entrypoint tool (`aux_pane` + `global`, all arguments optional for `{}` launch)
  registerAppTool(
    mcpServer,
    AGY_OPEN_TOOL_NAME,
    {
      title: '打开 Comfy 积木工坊',
      description:
        '打开 Comfy 积木工坊的内嵌画布或独立伴随窗，拼装 Krea 2 Turbo、Illustrious SDXL 与 Flux 工作流。可用 recipePath 导入通用配方或 PNG，先审积木再跑。',
      inputSchema: {
        recipePath: z
          .string()
          .optional()
          .describe(
            '可选：本地 .json 积木配方（.csrecipe.json 或 *_scratch_recipe.json）或 ComfyUI .png 原图路径；打开面板同时经红线体检安全载入画布并保持先审再跑模式。',
          ),
        initialView: z
          .enum(AGY_INITIAL_VIEW_VALUES)
          .optional()
          .describe(
            '可选：打开后默认聚焦的视图（studio / gallery / lora / train / env / settings / workflow / sweep），默认 studio。',
          ),
        presetId: z
          .string()
          .optional()
          .describe(
            '可选：打开时切换的内置或自定义模板 ID（未传 recipePath 时生效，保持先审再跑模式）。',
          ),
      },
      _meta: {
        ui: {
          resourceUri: AGY_UI_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Comfy 积木工坊', hideFloatingComposer: true },
            { type: 'global', title: 'Comfy 积木工坊' },
          ],
        },
      },
    },
    async (args, extra): Promise<CallToolResult> => {
      const signal = extra.signal ?? new AbortController().signal;
      const initialView: AgyInitialView = args?.initialView ?? 'studio';
      let loadedRecipe: AgyLoadedRecipeNotice | undefined;
      let loadedPreset: AgyOpenToolStructuredPayload['loadedPreset'];

      if (args?.recipePath?.trim()) {
        loadedRecipe = await loadRecipe(localServer, args.recipePath, signal);
      } else if (args?.presetId?.trim()) {
        const presetTool = localServer.tools.find((t) => t.name === 'comfy_preset_manage');
        const result = asPlainObject(
          await presetTool?.execute({ action: 'apply', presetId: args.presetId.trim() }, { signal }),
        );
        const ok = result?.ok === true;
        const message = typeof result?.messageZh === 'string' ? result.messageZh : '';
        loadedPreset = {
          ok,
          summaryZh: ok
            ? '已应用模板。'
            : message.startsWith('未找到模板')
              ? '未找到模板，请核对模板 ID 或中文标题。'
              : redact(message || '模板工具未就绪。').slice(0, 256),
        };
      }

      const health = localServer.mounted.getHealthSnapshot();
      const wsTool = localServer.tools.find((t) => t.name === 'comfy_workspace_get');
      const wsInfo = wsTool
        ? ((await wsTool.execute(
            { includeRawAst: false, includeModels: false },
            { signal },
          )) as Record<string, unknown>)
        : {};
      const summaryRec = asPlainObject(wsInfo.summary);

      const workspaceSummary = {
        workspaceId:
          typeof summaryRec?.workspaceId === 'string'
            ? summaryRec.workspaceId
            : health.activeWorkspaceId,
        title: typeof summaryRec?.title === 'string' ? redact(summaryRec.title) : 'Comfy 积木工坊',
        arch: typeof summaryRec?.arch === 'string' ? summaryRec.arch : 'krea2',
        tier: typeof summaryRec?.tier === 'string' ? summaryRec.tier : health.defaultTier,
        gateMode:
          typeof summaryRec?.gateMode === 'string' ? summaryRec.gateMode : health.defaultGateMode,
        simulatorMode: health.simulatorMode,
        gpuLabel: health.gpuLabel ?? 'RX 9070 XT 16G',
      };

      const structuredContent: AgyOpenToolStructuredPayload = {
        apiBaseUrl: localServer.apiBaseUrl,
        authToken: localServer.authToken,
        surfaceHint: 'auto',
        capabilities: localServer.capabilities,
        initialView,
        workspaceSummary,
        ...(loadedRecipe ? { loadedRecipe } : {}),
        ...(loadedPreset ? { loadedPreset } : {}),
      };

      // Note: model-facing `content` text intentionally omits `authToken` (mcp-app-development §3).
      const textLines = [
        `Comfy 积木工坊已就绪（${health.simulatorMode === 'rx9070xt_twin' ? '零显存仿真沙盒' : '真机模式'} · ${health.gpuLabel}）。`,
        `当前画布：「${workspaceSummary.title}」| 架构：${workspaceSummary.arch} | 档位：${workspaceSummary.tier} | 安全门禁：${workspaceSummary.gateMode}`,
      ];
      if (loadedRecipe) {
        textLines.push(
          loadedRecipe.appliedToCanvas
            ? `已载入配方：${loadedRecipe.filename}（${loadedRecipe.summaryZh}）`
            : `配方未载入：${loadedRecipe.summaryZh}`,
        );
      }
      if (loadedPreset) {
        textLines.push(loadedPreset.ok ? loadedPreset.summaryZh : `模板载入失败：${loadedPreset.summaryZh}`);
      }

      const caps = mcpServer.server.getClientCapabilities();
      const embedded = resourceRead || mcpServer.uiDeclared ||
        asPlainObject(asPlainObject(caps)?.extensions)?.[UI_EXTENSION] ||
        caps?.experimental?.[UI_EXTENSION] ||
        /antigravity/i.test(mcpServer.server.getClientVersion()?.name ?? '');
      if (!embedded) {
        const url = localServer.issueAppLaunchTicket({ platform: 'generic_mcp', initialView, loadedRecipe });
        const launched = await launch(url).then(result => result.launched, () => false);
        textLines.push(launched ? '已请求打开本机伴随窗。' : '未打开伴随窗，请检查浏览器或启动选项。');
      }

      // Preserve canonical recipe paths and workspace IDs unless the bootstrap exceeds its budget.
      const payload = Buffer.byteLength(JSON.stringify(structuredContent)) < 8192
        ? structuredContent
        : {
            ...structuredContent,
            workspaceSummary: { ...workspaceSummary, workspaceId: '', title: workspaceSummary.title.slice(0, 128) },
            ...(loadedRecipe ? { loadedRecipe: { ...loadedRecipe, recipePath: '' } } : {}),
          };
      return {
        content: [{ type: 'text', text: redact(textLines.join('\n')).replace(/[0-9a-f]{48,}/gi, '***') }],
        structuredContent: embedded ? { ...payload } : {
          initialView, workspaceSummary: payload.workspaceSummary, loadedRecipe: payload.loadedRecipe,
          loadedPreset: payload.loadedPreset,
          capabilities: { ...payload.capabilities, platform: 'generic_mcp', supportsChatBridge: false },
        },
      };
    },
  );

  // 2. Register all 12 host-agnostic Comfy Scratch Agent Tools as standard MCP tools
  for (const toolDef of localServer.tools) {
    mcpServer.registerTool(
      toolDef.name,
      {
        title: toolDef.name,
        description: toolDef.description,
        inputSchema: jsonSchemaObjectToZod(toolDef.parameters),
      },
      async (args, extra): Promise<CallToolResult> => {
        const signal = extra.signal ?? new AbortController().signal;
        try {
          const result = await toolDef.execute(args ?? {}, {
            signal,
            ...(extra.requestId !== undefined ? { callId: String(extra.requestId) } : {}),
          });
          const rendered = toolDef.output.render(args ?? {}, result);
          const structured = pickBoundedStructuredContent(result);
          return {
            content: normalizeRenderedTextContent(rendered, result, redact),
            ...(structured ? { structuredContent: structured } : {}),
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            isError: true,
            content: [{ type: 'text', text: `Tool ${toolDef.name} failed: ${redact(message)}` }],
          };
        }
      },
    );
  }

  let closed = false;
  return {
    mcpServer,
    localServer,
    resourceUri: AGY_UI_RESOURCE_URI,
    readAppHtml,
    async close() {
      if (closed) return;
      closed = true;
      await mcpServer.close().catch(() => {});
      await localServer.close().catch(() => {});
    },
  };
}
