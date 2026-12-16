import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ToolDefinition } from '../../dsh-ambient.js';
import { PROMPT_SNIPPET_KINDS } from '../../shared/prompt-snippets.js';
import { resolveDistroLayout } from '../distro-detector.js';
import type { HostFoundation } from './host-foundation.js';
import { readJsonBody, sendJson } from '../http-helpers.js';
import { ModelStorage, ModelStorageError } from './model-storage.js';
import { PromptSnippetError, PromptSnippetStore } from '../prompt-snippet-store.js';

const snippets = ['list_prompt_snippets', 'save_prompt_snippet', 'delete_prompt_snippet'];
const storage = ['scan_model_storage', 'cleanup_model_artifacts'];
const routes = new Map([
  ['env/storage/scan', 'scan_model_storage'], ['env/storage/prepare', 'prepare_model_operation'],
  ['env/storage/commit', 'commit_model_operation'], ['presets/snippets/list', 'list_prompt_snippets'],
  ['presets/snippets/save', 'save_prompt_snippet'], ['presets/snippets/delete', 'delete_prompt_snippet'],
]);

type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
/** The original text renderers read summaryZh / messageZh, not structured rows. */
function summarize(result: Fields, presets: boolean): string {
  if (presets) {
    if ('deleted' in result) return result.deleted ? '已删除所选词条。' : '词条已不存在。';
    const rows = Array.isArray(result.snippets) ? result.snippets : [result.snippet];
    const names = rows.slice(0, 12).map(item => String(object(item).labelZh).replace(/\s+/gu, ' '));
    return '提示词收藏：' + rows.length + ' 条。' + names.join('、') + (rows.length > 12 ? '…' : '');
  }
  const entries = Array.isArray(result.entries) ? result.entries : [];
  const bytes = Number(result.totalBytes ?? 0);
  const partial = result.truncated ? '（仅显示部分结果）' : '';
  return '本地盘点：' + entries.length + ' 项，' + bytes + ' 字节' + partial + '。未修改模型文件；请在环境抽屉逐项确认。';
}
function problem(error: unknown) {
  if (error instanceof ModelStorageError || error instanceof PromptSnippetError) {
    return { status: error.status, code: error.code, error: error.message };
  }
  if (object(error).status === 413) return { status: 413, code: 'E_TOO_LARGE', error: '请求内容过大。' };
  // Filesystem, parsing and verifier messages may contain paths or raw private data.
  return { status: 400, code: 'E_LIBRARY_OPERATION', error: '操作未完成，请检查文件、路径权限和格式。' };
}

/** Only the authenticated, same-origin workbench can obtain or redeem a destructive ticket. */
export class ModelStorageLibrary {
  private readonly snippets: PromptSnippetStore;
  private readonly models: ModelStorage;
  private committing = false;
  constructor(private readonly state: HostFoundation) {
    const { runtime, runtimeDeps, settings } = state;
    const shared = () => runtime.queueScheduler.resolveEffectiveSharedDirSync();
    this.snippets = new PromptSnippetStore(shared);
    this.models = new ModelStorage({
      roots: () => {
        const root = shared();
        if (settings.simulatorMode !== 'disabled' || !settings.comfyInstallDir.trim()) return { shared: root };
        const layout = resolveDistroLayout({
          comfyInstallDir: settings.comfyInstallDir, comfySharedDir: settings.comfySharedDir,
          pythonExecPath: settings.pythonExecPath, dshHome: runtimeDeps?.dshHome,
        });
        return { shared: root, installation: layout.mainPyExists ? layout.comfyCodeDir : undefined };
      },
      busy: () => Boolean((state.envSwitchInProgress && !this.committing) || runtime.cloud.remoteCompute ||
        runtime.queueScheduler.getQueueDepth() || runtime.queueScheduler.getIdleQueueDepth() ||
        runtime.processManager.state === 'executing' || runtime.processManager.ownershipMode === 'external_attached' ||
        ['uploading_dataset', 'training_running', 'cancelling', 'downloading_artifact', 'verifying_safetensors']
          .includes(runtime.trainerHub.getActiveSession()?.status ?? '') ||
        state.batchSweepManagerRef?.getActiveSweep()?.status === 'running' ||
        runtime.bootstrapProvisioner.getActiveJob()?.status === 'running' ||
        runtime.customNodeManager.getActiveJob()?.status === 'running'),
      referenced: name => {
        const text = JSON.stringify([state.activeWorkspace, state.storyboard?.snapshot(),
          runtime.presetLibrary.getCachedList(), runtime.trainerHub.getActiveSession()]).toLowerCase();
        return text.includes(name.toLowerCase());
      },
    });
  }

  private async execute(action: string, body: Fields, ui: boolean, signal?: AbortSignal): Promise<Fields> {
    signal?.throwIfAborted();
    switch (action) {
      case 'list_prompt_snippets': return { snippets: await this.snippets.list() };
      case 'save_prompt_snippet': return { snippet: await this.snippets.save(body) };
      case 'delete_prompt_snippet': return { deleted: await this.snippets.delete(body.id) };
      case 'scan_model_storage': return { ...await this.models.scan(signal) };
      case 'cleanup_model_artifacts': {
        // AI can suggest candidates only. Never expose an approval ticket to the model.
        const scan = await this.models.scan(signal);
        const entries = scan.entries.filter(e => e.action === 'cleanup');
        return { entries, totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0), truncated: scan.truncated };
      }
      case 'prepare_model_operation':
        if (ui) return { ...await this.models.prepare(body.operation, body.ids) };
        break;
      case 'commit_model_operation':
        if (ui) return this.state.withEnvApplyLock(async () => {
          if (this.committing || this.state.envSwitchInProgress) throw new ModelStorageError('E_STORAGE_BUSY', '环境切换中。');
          this.state.envSwitchInProgress = this.committing = true;
          try { return { ...await this.models.commit(body.ticket, body.confirmed, signal) }; }
          finally { this.state.envSwitchInProgress = this.committing = false; }
        });
    }
    throw new ModelStorageError('E_STORAGE_ACTION', '操作不可用。', 403);
  }

  matches(key: string): boolean { return routes.has(key); }

  async serve(key: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const action = routes.get(key);
    if (!action || method !== 'POST') { sendJson(res, 405, { ok: false, error: '请使用 POST。' }); return; }
    const abort = new AbortController();
    const cancel = () => abort.abort();
    req.once?.('aborted', cancel);
    res.once?.('close', cancel);
    try {
      const args = await readJsonBody(req, 16 * 1024);
      const result = await this.execute(action, args, true, abort.signal);
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      if (abort.signal.aborted || res.writableEnded) return;
      const { status, ...message } = problem(err);
      sendJson(res, status, { ok: false, ...message });
    } finally {
      req.off?.('aborted', cancel);
      res.off?.('close', cancel);
    }
  }

  /** Preserve the twelve original tools; extend both schemas before either adapter registers them. */
  extend(tool: ToolDefinition): ToolDefinition {
    if (tool.name !== 'comfy_preset_manage' && tool.name !== 'comfy_env_setup') return tool;
    const presets = tool.name === 'comfy_preset_manage';
    const actions = presets ? snippets : storage;
    const properties = object(tool.parameters.properties);
    const actionField = object(properties.action);
    const original = Array.isArray(actionField.enum) ? actionField.enum : [];
    const extra = presets ? {
      id: { type: 'string', maxLength: 64 }, kind: { type: 'string', enum: [...PROMPT_SNIPPET_KINDS] },
      english: { type: 'string', maxLength: 768 }, chinese: { type: 'string', maxLength: 768 },
    } : {};
    const fields = presets ? {
      snippets: { type: 'array', items: { type: 'object' } }, snippet: { type: 'object' }, deleted: { type: 'boolean' },
    } : {
      entries: { type: 'array', items: { type: 'object' } }, byCategory: { type: 'object' },
      totalBytes: { type: 'number' }, truncated: { type: 'boolean' },
    };
    return {
      ...tool,
      description: tool.description + (presets ? ' 支持本地中英词条收藏、列出和删除。' :
        ' 可盘点本地模型和列出清理建议；所有磁盘修改必须由用户返回工作台确认。'),
      parameters: { ...tool.parameters, properties: { ...properties, ...extra,
        action: { ...actionField, enum: [...original, ...actions] } } },
      output: { ...tool.output, schema: { ...tool.output.schema,
        properties: { ...object(tool.output.schema.properties), ...fields } } },
      execute: async (args, exec) => {
        const body = object(args);
        const action = typeof body.action === 'string' ? body.action.trim() : '';
        if (!actions.includes(action)) return tool.execute(args, exec);
        const base = presets ? { action, submittedToQueue: false, activePresetId: null, builtInPresets: [],
          customPresets: [], savedPreset: null, deletedPresetId: null } : { action, report: null, started: false,
          autoRunExemptBlocked: action === 'cleanup_model_artifacts', pendingBootstrapJob: null,
          discoveredDistros: [], recommendedPacks: [] };
        const message = presets ? 'messageZh' : 'summaryZh';
        try {
          const result = await this.execute(action, body, false, exec.signal);
          const rows = result.entries;
          if (Array.isArray(rows)) {
            while (rows.length > 0 && Buffer.byteLength(JSON.stringify(result)) > 480 * 1024) {
              rows.length = Math.floor(rows.length / 2);
              result.truncated = true;
            }
          }
          const response = { ...base, ...result, ok: true, [message]: summarize(result, presets) };
          if (Buffer.byteLength(JSON.stringify(response)) > 512 * 1024) {
            return { ...base, ok: false, [message]: '返回数据超过工具预算，请在工作台查看。' };
          }
          return response;
        } catch (err) {
          exec.signal.throwIfAborted();
          return { ...base, ok: false, [message]: problem(err).error };
        }
      },
    };
  }
}
