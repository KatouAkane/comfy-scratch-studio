import { epDraftTransport, epEndpoint } from './ep-draft-transport.js';
import { cspackTransport } from './cspack-transport.js';
import type {
  BatchSweepPreviewResult,
  BatchSweepSnapshot,
  BootstrapJobSnapshot,
  ComfyScratchPublicSettings,
  ComfyScratchSecretKey,
  CompileOutput,
  CustomNodeJobSnapshot,
  CustomStylePresetRecord,
  DiscoveredDistroCandidate,
  EnvironmentDiagnosticReport,
  ExecutionGateMode,
  GalleryArtworkRecord,
  HealthSnapshotPayload,
  LiveSketchResult,
  OfferLiveSketchFrameResult,
  HydratedModelPackCard,
  InstalledCustomNodeStatus,
  LoraDownloadResultPayload,
  LoraSearchResultPayload,
  LoraTrendingFeedResult,
  ProxyProbeStatus,
  QueueJobRecord,
  ScratchWorkspaceAst,
  SseEventEnvelope,
  StagePopoutInfoPayload,
  TrainingSessionSnapshot,
  TrainingVerifyCanvasResultPayload,
  TwinGpuProfileId,
  TwinGpuProfileSpec,
  WorkflowInspectionReport,
} from '../../shared/index.js';
import {
  buildRuntimeApiUrl,
  buildRuntimeEventStreamUrl,
  buildRuntimeFetchHeaders,
  getDefaultClientRuntimeBridge,
  type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import {
  ANIMATIC_TEXT_FILENAMES, type AnimaticTextFiles, type AnimaticTextRequest,
  type IdlePolicyView, type InstalledModelsMap, type StudioTransport,
} from './studio-types.js';

const animaticBodyMax = 512 * 1024;
const animaticTextMax = 1024 * 1024;
const animaticEnvelopeMax = 2 * animaticTextMax;
function animaticByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function animaticObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function matchesAnimaticShots(shots: unknown, ids: readonly string[]): boolean {
  return Array.isArray(shots) && shots.length === ids.length &&
    shots.every((shot, index) => animaticObject(shot)?.tabId === ids[index]);
}
async function readAnimaticText(response: Response, request: AnimaticTextRequest, signal: AbortSignal): Promise<AnimaticTextFiles> {
  const invalid = '宿主没有返回可下载的分镜文本。';
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 409) throw new Error('分镜或成图已变化，请重新选择后再导出。');
    throw new Error('宿主拒绝了分镜导出；未下载文件。');
  }
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  const length = response.headers.get('content-length');
  if (mime !== 'application/json' || (length !== null &&
      (!/^[0-9]+$/.test(length) || Number(length) > animaticEnvelopeMax))) {
    void response.body?.cancel().catch(() => {});
    throw new Error(invalid);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(invalid);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '', complete = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > animaticEnvelopeMax) throw new Error(invalid);
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    complete = true;
  } catch {
    throw new Error(invalid);
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    const outer = animaticObject(JSON.parse(text));
    const files = animaticObject(outer?.files);
    if (outer?.ok !== true || Object.keys(outer).length !== 2 || !files ||
        Object.keys(files).length !== ANIMATIC_TEXT_FILENAMES.length) throw new Error(invalid);
    let fileBytes = 0;
    for (const filename of ANIMATIC_TEXT_FILENAMES) {
      const value = files[filename];
      if (!Object.hasOwn(files, filename) || typeof value !== 'string' || !value) throw new Error(invalid);
      fileBytes += animaticByteLength(value);
      if (fileBytes > animaticTextMax) throw new Error(invalid);
    }
    const bounded = files as AnimaticTextFiles;
    const manifest = animaticObject(JSON.parse(bounded['animatic.json']));
    if (manifest?.schema !== 'ComfyScratch/animatic/1' || manifest.projectId !== request.workspaceId ||
        !matchesAnimaticShots(manifest.shots, request.tabIds) ||
        !matchesAnimaticShots(JSON.parse(bounded['timeline.json']), request.tabIds) ||
        !/^1\r?\n[0-9]{2}:[0-9]{2}:[0-9]{2},[0-9]{3} --> /.test(bounded['timeline.srt']) ||
        !bounded['timeline.csv'].startsWith('\ufeff') || !bounded['timeline.csv'].includes('\n')) {
      throw new Error(invalid);
    }
    return bounded;
  } catch {
    throw new Error(invalid);
  }
}

/**
 * Creates the host-agnostic browser transport driven by `ClientRuntimeBridge` (T021-A).
 * Under DSH default bridge: uses relative `'comfy-scratch/api/...'` paths with zero hardcoded ports.
 * Under AGY / Standalone bridge: uses injected loopback `apiBaseUrl` + `X-Comfy-Scratch-Token` / `?token=`.
 */
export function createHostTransport(bridge?: ClientRuntimeBridge): StudioTransport {
  const resolvedBridge = bridge ?? getDefaultClientRuntimeBridge();
  const readHeaders = buildRuntimeFetchHeaders(resolvedBridge);
  const hasReadHeaders = Object.keys(readHeaders).length > 0;
  const writeHeaders = buildRuntimeFetchHeaders(resolvedBridge, { isWrite: true, json: true });

  const fetchGet = (subPath: string): Promise<Response> =>
    fetch(
      buildRuntimeApiUrl(resolvedBridge, subPath),
      hasReadHeaders ? { cache: 'no-store', headers: readHeaders } : { cache: 'no-store' },
    );

  const fetchWrite = (
    subPath: string,
    method: 'POST' | 'PUT',
    body: string,
  ): Promise<Response> =>
    fetch(buildRuntimeApiUrl(resolvedBridge, subPath), {
      method,
      headers: writeHeaders,
      body,
    });

  async function readJsonSafely(response: Response): Promise<{
    readonly data: Record<string, unknown> | null;
    readonly rawText: string;
  }> {
    if (typeof response.text === 'function') {
      const rawText = await response.text().catch(() => '');
      if (!rawText.trim()) return { data: null, rawText };
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { data: parsed as Record<string, unknown>, rawText };
        }
        return { data: null, rawText };
      } catch {
        return { data: null, rawText };
      }
    }
    try {
      const parsed: unknown = await response.json();
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { data: parsed as Record<string, unknown>, rawText: '' };
      }
      return { data: null, rawText: '' };
    } catch {
      return { data: null, rawText: '' };
    }
  }

  async function checked(response: Response) {
    const { data, rawText } = await readJsonSafely(response);
    if (!response.ok) {
      const statusLabel = typeof response.status === 'number' ? `HTTP ${response.status}` : '请求失败';
      const detail =
        (typeof data?.error === 'string' && data.error.trim()) ||
        (typeof data?.status === 'string' && data.status.trim()) ||
        (rawText.trim() && !rawText.trimStart().startsWith('<') ? rawText.trim().slice(0, 200) : '');
      throw new Error(detail || `请求失败 (${statusLabel})`);
    }
    if (!data) {
      const statusLabel = typeof response.status === 'number' ? `HTTP ${response.status}` : '未知状态';
      throw new Error(`服务端返回空响应或非 JSON 内容 (${statusLabel})`);
    }
    if (!data.ok) {
      const detail =
        (typeof data.error === 'string' && data.error.trim()) ||
        (typeof data.status === 'string' && data.status.trim()) ||
        '请求失败';
      throw new Error(detail);
    }
    return data as any;
  }

  return {
    ...epDraftTransport(resolvedBridge),
    ...cspackTransport(resolvedBridge),
    async fetchGalleryRecipe(entryId) {
      return (await checked(await fetchGet('api/gallery/recipe?entryId=' + encodeURIComponent(entryId)))).entry;
    },
    async inspectLocal(arch) {
      return (await checked(await fetchGet('api/lora/local-inspect?arch=' + arch))).localInspectItems;
    },
    async exportColabBundle(sessionId) {
      return checked(await fetchWrite('api/train/export-colab-bundle','POST',JSON.stringify({sessionId})));
    },
    async prepareDirector(workspace,edit) {
      return checked(await fetchWrite('api/workspace/director','POST',JSON.stringify({...edit,workspace,prepareOnly:true})));
    },
    async exportNative(workspace) {
      return checked(await fetchWrite('api/workspace/export-native','POST',JSON.stringify({workspace})));
    },
    async renderParallax(body) {
      const res = await fetchWrite('api/motion/render-parallax','POST',JSON.stringify({...body, archive:true}));
      if (!res.ok) {
        const { data } = await readJsonSafely(res);
        throw new Error((typeof data?.error === 'string' && data.error) || `渲染失败 (HTTP ${res.status})`);
      }
      const id = res.headers.get('X-Gallery-Entry-Id');
      await res.blob();
      if (!id) throw new Error('动效未归档');
      return id;
    },
    async fetchWorkspace() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetchGet('api/workspace');
      if (!resp.ok) return null;
      return (await resp.json()) as {
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
      };
    },
    async putWorkspace(workspace, options) {
      if (typeof fetch !== 'function') return;
      const resp = await fetchWrite(
        'api/workspace',
        'PUT',
        JSON.stringify({
          workspace,
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        }),
      );
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspaceRevision?: number;
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
      return {
        ...parsed,
        ok: resp.ok && parsed.ok !== false,
        status: resp.status,
      };
    },
    async setWorkspaceGateMode(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换安全门禁' };
      const resp = await fetchWrite('api/workspace/gate-mode', 'POST', JSON.stringify(params));
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
        readonly gateMode?: ExecutionGateMode;
        readonly workspaceConflict?: boolean;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        status: resp.status,
        ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
        ...(parsed.workspace ? { workspace: parsed.workspace } : {}),
        ...(typeof parsed.workspaceRevision === 'number'
          ? { workspaceRevision: parsed.workspaceRevision }
          : {}),
        ...(parsed.gateMode === 'review_first' || parsed.gateMode === 'auto_run'
          ? { gateMode: parsed.gateMode }
          : {}),
        ...(parsed.workspaceConflict === true ? { workspaceConflict: true } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async applyPreset(presetId, tier, options) {
      if (typeof fetch !== 'function') return;
      const resp = await fetchWrite(
        'api/workspace/preset',
        'POST',
        JSON.stringify({
          presetId,
          ...(tier ? { tier } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        }),
      );
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
        readonly gateMode?: ExecutionGateMode;
        readonly error?: string;
      };
      return {
        ...parsed,
        ok: resp.ok && parsed.ok !== false,
        status: resp.status,
      };
    },
    async fetchPresets() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchGet('api/presets');
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly customPresets?: readonly CustomStylePresetRecord[];
      };
    },
    async saveCustomPreset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存模板请求' };
      const resp = await fetchWrite('api/presets/save', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly created?: boolean;
        readonly preset?: CustomStylePresetRecord;
        readonly customPresets?: readonly CustomStylePresetRecord[];
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async deleteCustomPreset(presetId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除模板请求' };
      const resp = await fetchWrite('api/presets/delete', 'POST', JSON.stringify({ presetId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly deletedPresetId?: string;
        readonly customPresets?: readonly CustomStylePresetRecord[];
        readonly error?: string;
      };
    },
    async submitQueue(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持提交请求' };
      const resp = await fetchWrite('api/queue/submit', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async retryDeadlockedJob(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持重试请求' };
      const resp = await fetchWrite('api/queue/retry-deadlock', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async cancelJob(jobId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消请求' };
      const resp = await fetchWrite('api/queue/cancel', 'POST', JSON.stringify({ jobId }));
      return (await resp.json()) as { ok: boolean; job?: QueueJobRecord; error?: string };
    },
    async purgeVram() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchWrite('api/queue/free', 'POST', '{}');
      return { ok: resp.ok };
    },
    async updateIdlePolicy(patch) {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchWrite('api/queue/idle-config', 'POST', JSON.stringify(patch));
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as { ok: boolean; idleState?: Partial<IdlePolicyView> };
    },
    async fetchPopoutInfo() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetchGet('api/stage/popout-info');
      if (!resp.ok) return null;
      return (await resp.json()) as StagePopoutInfoPayload;
    },
    async fetchLocalModels() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchGet('api/models');
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as {
        ok: boolean;
        catalog?: Partial<InstalledModelsMap>;
      };
    },
    async probeLoraConnectivity(domesticOnly = false) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持连通性探测' };
      const resp = await fetchGet(`api/lora/probe?domesticOnly=${domesticOnly ? 'true' : 'false'}`);
      return (await resp.json()) as {
        ok: boolean;
        proxyProbe?: ProxyProbeStatus;
        error?: string;
      };
    },
    async fetchLoraTrending(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取热门榜单' };
      const qs = new URLSearchParams({
        arch: params.arch,
        category: params.category,
        domesticOnly: params.domesticOnly ? 'true' : 'false',
        ...(params.refresh ? { refresh: 'true' } : {}),
      });
      const resp = await fetchGet(`api/lora/trending?${qs.toString()}`);
      if (!resp.ok) return { ok: false, error: `热门榜单读取失败（HTTP ${resp.status}）` };
      return (await resp.json()) as { ok: boolean; error?: string } & Partial<LoraTrendingFeedResult>;
    },
    async searchLoras(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持搜 LoRA 请求' };
      const resp = await fetchWrite('api/lora/search', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; error?: string } & Partial<LoraSearchResultPayload>;
    },
    async confirmDownloadLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持 LoRA 下载' };
      const resp = await fetchWrite('api/lora/download', 'POST', JSON.stringify(params));
      return (await resp.json()) as
        | LoraDownloadResultPayload
        | { readonly ok: false; readonly code?: string; readonly error?: string };
    },
    async mountLocalLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持挂载请求' };
      const resp = await fetchWrite('api/lora/mount', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly blockId?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async fetchTrainingState() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持获取炼丹状态' };
      const resp = await fetchGet('api/training/state');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot | null;
        readonly error?: string;
      };
    },
    async upsertTrainingSession(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持炼丹会话请求' };
      const resp = await fetchWrite('api/training/session', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async importTrainingDataset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集导入' };
      const resp = await fetchWrite('api/training/dataset/import', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly addedCount?: number;
        readonly error?: string;
      };
    },
    async curateTrainingDataset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集校对' };
      const resp = await fetchWrite('api/training/dataset/curate', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async confirmTrainingGrid(sessionId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集确认' };
      const resp = await fetchWrite(
        'api/training/dataset/confirm',
        'POST',
        JSON.stringify(sessionId ? { sessionId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async approveTraining(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持炼丹审批' };
      const resp = await fetchWrite('api/training/approve', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async cancelTraining(sessionId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消炼丹' };
      const resp = await fetchWrite(
        'api/training/cancel',
        'POST',
        JSON.stringify(sessionId ? { sessionId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async buildTrainingVerificationCanvas(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成验收画布' };
      const resp = await fetchWrite('api/training/verify-canvas', 'POST', JSON.stringify(params));
      return (await resp.json()) as
        | (TrainingVerifyCanvasResultPayload & { readonly session?: TrainingSessionSnapshot })
        | { readonly ok: false; readonly error?: string };
    },
    async inspectEnvironment() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持环境体检' };
      const resp = await fetchGet('api/env/inspect');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: EnvironmentDiagnosticReport;
        readonly discoveredDistros?: readonly DiscoveredDistroCandidate[];
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly bootstrapJob?: BootstrapJobSnapshot | null;
        readonly customNodes?: readonly InstalledCustomNodeStatus[];
        readonly customNodeJob?: CustomNodeJobSnapshot | null;
        readonly twinProfiles?: {
          readonly activeProfileId: TwinGpuProfileId;
          readonly profiles: readonly TwinGpuProfileSpec[];
        };
        readonly error?: string;
      };
    },
    async scanExistingDistros(customRootDir) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持扫描整合包' };
      const resp = await fetchWrite(
        'api/env/scan',
        'POST',
        JSON.stringify(customRootDir ? { customRootDir } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly candidates?: readonly DiscoveredDistroCandidate[];
        readonly error?: string;
      };
    },
    async applyEnvironmentConfig(patch) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换环境配置' };
      const resp = await fetchWrite('api/env/apply', 'POST', JSON.stringify(patch));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: EnvironmentDiagnosticReport;
        readonly health?: HealthSnapshotPayload;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async prepareColdStartEnroll(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持冷启授权登记' };
      const resp = await fetchWrite('api/env/enroll/prepare', 'POST', JSON.stringify(params));
      return await resp.json();
    },
    async claimColdStartEnrollToken(ticketId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持领取授权凭证' };
      const resp = await fetchWrite('api/env/enroll/claim', 'POST', JSON.stringify({ ticketId }));
      return await resp.json();
    },
    async confirmColdStartEnroll(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持确认冷启授权' };
      const resp = await fetchWrite('api/env/enroll/confirm', 'POST', JSON.stringify(params));
      return await resp.json();
    },
    async importLocalModelWeight(params) {
      const resp = await fetchWrite('api/env/bootstrap/import-local-weight', 'POST', JSON.stringify(params));
      return await resp.json();
    },
    async prepareBootstrapPlan(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成部署确认单' };
      const resp = await fetchWrite('api/env/bootstrap/prepare', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async claimBootstrapToken(planId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持领取部署确认凭证' };
      const resp = await fetchWrite('api/env/bootstrap/claim', 'POST', JSON.stringify({ planId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly planId?: string;
        readonly confirmationToken?: string;
        readonly expiresAt?: string;
        readonly error?: string;
      };
    },
    async startApprovedBootstrap(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持启动部署' };
      const resp = await fetchWrite('api/env/bootstrap/start', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async cancelBootstrap() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消部署' };
      const resp = await fetchWrite('api/env/bootstrap/cancel', 'POST', '{}');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot | null;
        readonly error?: string;
      };
    },
    async useInstalledBasePack(packId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换底座' };
      const resp = await fetchWrite('api/env/bootstrap/use-pack', 'POST', JSON.stringify({ packId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async uploadInputImage(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持上传参考图' };
      const resp = await fetchWrite('api/media/upload-input', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly filename?: string;
        readonly relativePath?: string;
        readonly viewUrl?: string;
        readonly frozenRelPath?: string | null;
        readonly maskAreaKnown?: boolean;
        readonly maskAreaRatio?: number | null;
        readonly maskFrozenPath?: string | null;
        readonly maskFingerprint?: string | null;
        readonly error?: string;
      };
    },
    async prepareCustomNodes(selectedNodes) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成扩展节点确认单' };
      const resp = await fetchWrite('api/env/nodes/prepare', 'POST', JSON.stringify({ selectedNodes }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: CustomNodeJobSnapshot;
        readonly error?: string;
      };
    },
    async claimCustomNodeToken(ticketId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持领取扩展确认凭证' };
      const resp = await fetchWrite('api/env/nodes/claim', 'POST', JSON.stringify({ ticketId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly ticketId?: string;
        readonly confirmationToken?: string;
        readonly expiresAt?: string;
        readonly error?: string;
      };
    },
    async startApprovedCustomNodes(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持安装扩展节点' };
      const resp = await fetchWrite('api/env/nodes/install', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: CustomNodeJobSnapshot;
        readonly nodes?: readonly InstalledCustomNodeStatus[];
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async recoverCustomNode(jobId) {
      const resp = await fetchWrite('api/env/nodes/recover', 'POST', JSON.stringify({ jobId }));
      return await resp.json();
    },
    async toggleCustomNode(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换扩展节点状态' };
      const resp = await fetchWrite('api/env/nodes/toggle', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly nodes?: readonly InstalledCustomNodeStatus[];
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async selectTwinProfile(profileId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换仿真显卡画像' };
      const resp = await fetchWrite(
        'api/env/twin-profiles/select',
        'POST',
        JSON.stringify({ profileId }),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async saveCustomTwinProfile(input) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存自定义仿真显卡' };
      const resp = await fetchWrite('api/env/twin-profiles/save', 'POST', JSON.stringify(input));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly created?: TwinGpuProfileSpec;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async deleteCustomTwinProfile(profileId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除自定义仿真显卡' };
      const resp = await fetchWrite(
        'api/env/twin-profiles/delete',
        'POST',
        JSON.stringify({ profileId }),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async configureLiveSketch(request) {
      const resp = await fetchWrite('api/workspace', 'PUT', JSON.stringify(request));
      return (await resp.json()) as LiveSketchResult;
    },
    async offerLiveSketchFrame(request) {
      const resp = await fetchWrite('api/queue/submit', 'POST', JSON.stringify(request));
      return (await resp.json()) as OfferLiveSketchFrameResult;
    },
    async inspectWorkflow(params) {
      const resp = await fetchWrite('api/workflow/inspect', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: WorkflowInspectionReport | null;
        readonly appliedToWorkspace?: boolean;
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async studioAction(route,body){
      return checked(await (body ? fetchWrite('api/'+route,'POST',JSON.stringify(body)) : fetchGet('api/'+route)));
    },
    async exportAnimaticText(request, signal) {
      signal.throwIfAborted();
      const body = JSON.stringify(request);
      if (body.length > animaticBodyMax || animaticByteLength(body) > animaticBodyMax) {
        throw new Error('分镜导出请求超过容量上限。');
      }
      const response = await fetch(buildRuntimeApiUrl(resolvedBridge, 'api/storyboard/export-animatic'), {
        method: 'POST', headers: writeHeaders, body, signal, cache: 'no-store', redirect: 'error',
      });
      return readAnimaticText(response, request, signal);
    },
    async storyboard(route,body={}){
      const url='api/storyboard/'+route;
      // Same list endpoint, but never carry a descriptor, follow redirects or retry a confirmation.
      if (route === 'list' && 'epDraftRefresh' in body && body.epDraftRefresh === true) {
        if (!epEndpoint(resolvedBridge)) throw new Error('请在同源工作台更新分镜。');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
          const res = await fetch(buildRuntimeApiUrl(resolvedBridge, url), {
            method: 'GET', headers: readHeaders, mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
          });
          if (!res.ok || res.redirected) throw new Error('未能更新分镜。');
          return await res.json();
        } finally { clearTimeout(timer); }
      }
      const resp=route==='list'?await fetchGet(url):await fetchWrite(url,'POST',JSON.stringify(body));
      return resp.json();
    },
    async fetchGallery(filter) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持查询作品画廊' };
      const qs = new URLSearchParams();
      if (filter?.q) qs.set('q', filter.q);
      if (filter?.arch && filter.arch !== 'all') qs.set('arch', filter.arch);
      if (filter?.starredOnly) qs.set('starredOnly', 'true');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const resp = await fetchGet(`api/gallery/list${suffix}`);
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async starGalleryEntry(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持星标操作' };
      const resp = await fetchWrite('api/gallery/star', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entry?: GalleryArtworkRecord;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async deleteGalleryEntry(entryId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除作品' };
      const resp = await fetchWrite('api/gallery/delete', 'POST', JSON.stringify({ entryId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly deletedEntryId?: string;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async restoreGalleryEntry(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持恢复配方' };
      const resp = await fetchWrite('api/gallery/restore', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entry?: GalleryArtworkRecord;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async sendGalleryToInput(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持送入参考图' };
      const resp = await fetchWrite('api/gallery/send-to-input', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly relativePath?: string;
        readonly viewUrl?: string;
        readonly mountedBlockId?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async fetchSweepStatus() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取批次状态' };
      const resp = await fetchGet('api/sweep/status');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly sweep?: BatchSweepSnapshot | null;
        readonly error?: string;
      };
    },
    async previewBatchSweep(request) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持批次预检' };
      const resp = await fetchWrite('api/sweep/preview', 'POST', JSON.stringify(request));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly preview?: BatchSweepPreviewResult;
        readonly error?: string;
      };
    },
    async startBatchSweep(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持启动串行批次' };
      const bodyPayload = params.request
        ? {
            ...params.request,
            ...(params.sweepId ? { sweepId: params.sweepId } : {}),
            userApproved: params.userApproved,
          }
        : {
            ...(params.sweepId ? { sweepId: params.sweepId } : {}),
            userApproved: params.userApproved,
          };
      const resp = await fetchWrite('api/sweep/start', 'POST', JSON.stringify(bodyPayload));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly status?: string;
        readonly sweep?: BatchSweepSnapshot;
        readonly preview?: BatchSweepPreviewResult;
        readonly error?: string;
      };
    },
    async cancelBatchSweep(sweepId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持停止批次' };
      const resp = await fetchWrite(
        'api/sweep/cancel',
        'POST',
        JSON.stringify(sweepId ? { sweepId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly sweep?: BatchSweepSnapshot | null;
        readonly error?: string;
      };
    },
    async applySweepCell(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持采纳网格参数' };
      const resp = await fetchWrite('api/sweep/apply-cell', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly cellIndex?: number;
        readonly seed?: number;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async fetchHostSettings() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取宿主设置' };
      const resp = await fetchGet('api/settings');
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly settings?: ComfyScratchPublicSettings;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async updateHostSettings(patch) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存宿主设置' };
      const resp = await fetchWrite('api/settings', 'POST', JSON.stringify(patch));
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly settings?: ComfyScratchPublicSettings;
        readonly health?: HealthSnapshotPayload;
        readonly updatedSecretKeys?: readonly ComfyScratchSecretKey[];
        readonly clearedSecretKeys?: readonly ComfyScratchSecretKey[];
        readonly code?: string;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(parsed.health ? { health: parsed.health } : {}),
        ...(parsed.updatedSecretKeys ? { updatedSecretKeys: parsed.updatedSecretKeys } : {}),
        ...(parsed.clearedSecretKeys ? { clearedSecretKeys: parsed.clearedSecretKeys } : {}),
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async resolveMediaDiskPath(mediaViewUrl) {
      if (typeof fetch !== 'function') return null;
      const trimmed = mediaViewUrl.trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
        return null;
      }
      const queryIdx = trimmed.indexOf('?');
      if (queryIdx < 0) return null;
      const queryParams = new URLSearchParams(trimmed.slice(queryIdx + 1));
      const filename = queryParams.get('filename') ?? '';
      if (!filename) return null;
      const type = queryParams.get('type') ?? 'output';
      const subfolder = queryParams.get('subfolder') ?? '';
      const nextParams = new URLSearchParams({ type, filename });
      if (subfolder) nextParams.set('subfolder', subfolder);
      const resp = await fetchGet(`api/media/resolve-path?${nextParams.toString()}`);
      if (!resp.ok) return null;
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly imagePath?: string;
      };
      return parsed.ok === true && typeof parsed.imagePath === 'string' && parsed.imagePath.trim()
        ? parsed.imagePath.trim()
        : null;
    },
    openEventStream(onEvent, onStatus) {
      if (typeof EventSource !== 'function') {
        onStatus('offline');
        return () => {};
      }
      onStatus('connecting');
      const es = new EventSource(buildRuntimeEventStreamUrl(resolvedBridge));
      const eventTypes: readonly SseEventEnvelope['type'][] = [
        'snapshot',
        'workspace_updated',
        'macros_updated',
        'presets_updated',
        'job_progress',
        'preview_frame',
        'watchdog_deadlock',
        'vram_purged',
        'lora_candidates',
        'lora_download_progress',
        'training_status',
        'bootstrap_progress',
        'custom_nodes_progress',
        'env_updated',
        'workflow_inspected',
        'sketch_state',
        'storyboard_updated',
        'gallery_updated',
        'sweep_updated',
        'settings_updated',
      ];
      const handleMessage = (raw: Event) => {
        const msg = raw as MessageEvent<string>;
        if (typeof msg.data !== 'string') return;
        try {
          const parsed = JSON.parse(msg.data) as SseEventEnvelope;
          onEvent(parsed);
        } catch {
          // ignore malformed SSE payload
        }
      };
      es.onopen = () => {
        onStatus('connected');
      };
      es.onerror = () => {
        onStatus(es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting');
      };
      for (const evt of eventTypes) {
        es.addEventListener(evt, handleMessage);
      }
      return () => {
        for (const evt of eventTypes) {
          es.removeEventListener(evt, handleMessage);
        }
        es.close();
      };
    },
  };
}

/** Backwards-compatible alias for `createHostTransport`. */
export const createRelativeHostTransport = createHostTransport;
