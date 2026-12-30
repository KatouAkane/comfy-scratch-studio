import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { collectActiveWorkflowTopology } from '../../compiler/index.js';
import { referenceInputs } from '../../compiler/creative-guards.js';
import { mountInputImageIntoWorkspace } from '../../compiler/workspace-mutations.js';
import type { ExecutionGateMode, LiveSketchMode, LiveSketchResult, LiveSketchState } from '../../shared/index.js';
import { sendJson } from '../http-helpers.js';
import type { SketchState } from '../queue-scheduler/sketch-lifecycle.js';
import { freezeLiveSketchPng, readLiveSketchPng } from './live-sketch-input.js';
import type { HostFoundation } from './host-foundation.js';

type Owner = {
  readonly id: string;
  readonly mode: LiveSketchMode;
  readonly workspaceId: string;
  readonly revision: number;
  readonly epoch: number;
  readonly gate: ExecutionGateMode;
};

export function isLocalSketchRequest(req: IncomingMessage): boolean {
  const peer = req.socket?.remoteAddress;
  return peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
}

function publicState(raw: SketchState): LiveSketchState {
  const { sessionId, mode, tag, pending, active, pendingCount, phase, resultRef } = raw;
  return { sessionId, mode, tag, pending, active, pendingCount, phase,
    ...(phase === 'succeeded' && resultRef ? { resultRef } : {}) };
}

class LiveSketchHost {
  private owner: Owner | null = null;
  private stagingFailed = false;
  constructor(private readonly host: HostFoundation) {}

  private available(): boolean {
    const { settings, runtime, envSwitchInProgress } = this.host;
    return !this.stagingFailed && !envSwitchInProgress && !runtime.cloud.remoteCompute &&
      settings.simulatorMode === 'rx9070xt_twin' && runtime.processManager.ownershipMode === 'simulator_twin';
  }

  private current(owner: Owner): boolean {
    const h = this.host;
    return this.owner === owner && this.available() && h.activeWorkspace.workspaceId === owner.workspaceId &&
      h.workspaceRevision === owner.revision && h.gateModeEpoch === owner.epoch &&
      h.authoritativeGateMode === owner.gate && (owner.mode !== 'live' || owner.gate === 'auto_run');
  }

  private emit(raw: SketchState, owner: Owner): void {
    if (this.owner !== owner || (raw.phase !== 'closed' && !this.current(owner))) return;
    this.host.broadcastSse('sketch_state', { state: publicState(raw) });
  }

  private close(owner: Owner): boolean {
    if (this.owner !== owner) return false;
    const closed = this.host.runtime.queueScheduler.closeSketchSession(owner.id);
    this.owner = null;
    return closed;
  }

  snapshot(): LiveSketchState | null {
    const owner = this.owner;
    if (!owner) return null;
    if (!this.current(owner)) {
      this.close(owner);
      return null;
    }
    const state = this.host.runtime.queueScheduler.getSketchState();
    return state?.sessionId === owner.id ? publicState(state) : null;
  }

  configure(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>): void {
    if (!isLocalSketchRequest(req)) return this.reject(res, 403, 'LOCAL_ONLY', '草图会话仅限本机工作台。');
    if (body.op === 'status') {
      sendJson(res, 200, { ok: true, state: this.snapshot(), available: this.available() });
      return;
    }
    if (body.op === 'close') {
      const owner = this.owner;
      if (!owner || body.sessionId !== owner.id || !this.close(owner)) {
        return this.reject(res, 409, 'BUSY', '草图会话已关闭或更换。');
      }
      sendJson(res, 200, { ok: true, state: null });
      return;
    }
    if (body.op !== 'open' || (body.mode !== 'manual' && body.mode !== 'live')) {
      return this.reject(res, 400, 'INVALID', '请选择手动预览或实时预览。');
    }
    if (!this.available()) return this.reject(res, 409, 'NOT_AVAILABLE', '草图预览目前仅支持本机仿真沙盒。');
    if (body.baseRevision !== this.host.workspaceRevision) {
      return this.reject(res, 409, 'STALE_REVISION', '画布版本已更新，请重新打开草图。');
    }
    const gate = this.host.authoritativeGateMode;
    if (body.mode === 'live' && (gate !== 'auto_run' || body.consent !== true)) {
      return this.reject(res, 403, 'REVIEW_REQUIRED', '实时预览需要已有自动运行权限，并在本机明确开启。');
    }
    if (this.snapshot() || this.host.runtime.queueScheduler.hasSketchEnvironmentHold()) {
      return this.reject(res, 409, 'BUSY', '已有草图会话或正在释放上一次预览，请稍后重试。');
    }
    const owner: Owner = { id: randomUUID(), mode: body.mode, workspaceId: this.host.activeWorkspace.workspaceId,
      revision: this.host.workspaceRevision, epoch: this.host.gateModeEpoch, gate };
    this.owner = owner;
    if (!this.host.runtime.queueScheduler.openSketchSession({
      sessionId: owner.id, mode: owner.mode, isCurrent: () => this.current(owner),
      onChange: (state) => this.emit(state, owner),
    })) {
      this.owner = null;
      return this.reject(res, 409, 'BUSY', '无法打开草图会话。');
    }
    sendJson(res, 200, { ok: true, state: this.snapshot() });
  }

  offer(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>): void {
    if (!isLocalSketchRequest(req)) return this.reject(res, 403, 'LOCAL_ONLY', '草图会话仅限本机工作台。');
    const owner = this.owner;
    if (!owner || body.sessionId !== owner.id || !this.current(owner)) {
      if (owner && !this.current(owner)) this.close(owner);
      return this.reject(res, 409, 'STALE_REVISION', '草图会话或画布版本已更新，请重新打开。');
    }
    if (typeof body.sequence !== 'number' || !Number.isSafeInteger(body.sequence) || body.sequence < 1 ||
        typeof body.guidePct !== 'number' || !Number.isInteger(body.guidePct) || body.guidePct < 0 || body.guidePct > 100 ||
        (body.trigger !== 'edit' && body.trigger !== 'manual')) {
      return this.reject(res, 400, 'INVALID', '草图帧编号或引导强度无效。');
    }
    if ((body.trigger === 'manual' && body.userApproved !== true) ||
        (body.trigger === 'edit' && owner.mode !== 'live')) {
      return this.reject(res, 403, 'REVIEW_REQUIRED', '请在本机手动确认这一帧。');
    }
    const bytes = readLiveSketchPng(body.pngBase64);
    if (!bytes) return this.reject(res, 400, 'INVALID', '仅接受 512×512 以内、1.25 MiB 以内的画板 PNG。');
    const guidePct = body.guidePct;
    const offer = this.host.runtime.queueScheduler.offerSketchFrame({
      sessionId: owner.id, sequence: body.sequence, trigger: body.trigger, bytes,
      requiresReview: owner.gate === 'review_first', approvedCurrentFrame: body.trigger === 'manual' && body.userApproved === true,
    }, (png, _tag, signal) => this.prepare(owner, png, guidePct, signal));
    if (!offer.accepted) {
      return this.reject(res, offer.reason === 'invalid' ? 400 : 409,
        offer.reason === 'invalid' ? 'INVALID' : 'STALE_REVISION', '此帧未接收，请保留最新草图。');
    }
    sendJson(res, 202, { ok: true, tag: offer.tag, readyAt: offer.readyAt, state: this.snapshot() });
  }

  private async prepare(owner: Owner, bytes: Uint8Array, guidePct: number, signal: AbortSignal) {
    if (!this.current(owner) || signal.aborted) return null;
    const previous = this.host.activeWorkspace;
    const topology = collectActiveWorkflowTopology(previous);
    if (topology.inpaintBlocks.length || topology.expertSecondSamplers.length ||
        topology.activeBlocks.some((b) => b.kind === 'video_motion_i2v') ||
        referenceInputs(topology.activeBlocks).some((ref) => ref.block.kind !== 'image_load_img2img')) return null;
    const isCurrent = () => this.current(owner);
    const staged = await freezeLiveSketchPng(this.host.runtime.processManager.activeFrozenInputDir, bytes, signal, isCurrent)
      .catch(() => { this.stagingFailed = true; return null; });
    if (!staged) return null;
    const cleanup = async () => {
      try { await staged.cleanup(); }
      catch { this.stagingFailed = true; throw new Error('草图临时输入未能安全退役。'); }
    };
    let handedOff = false;
    try {
      if (signal.aborted || !isCurrent()) return null;
      const mounted = mountInputImageIntoWorkspace(previous, {
        target: 'img2img', relativePath: staged.image.sourcePath, frozenRelPath: staged.image.frozenRelPath,
      });
      const block = mounted.workspace.blocks[mounted.mountedBlockId];
      if (!block) return null;
      const denoise = Math.round((0.9 - guidePct * 0.007) * 1000) / 1000;
      const workspace = this.host.setGateModeOnAst({ ...mounted.workspace, blocks: {
        ...mounted.workspace.blocks, [block.id]: { ...block, params: { ...block.params, denoise } },
      } }, owner.gate);
      handedOff = true;
      return { params: { workspace, requireHostMaskMeasurement: true,
        measuredInputImages: { [block.id]: staged.image } }, cleanup, isCurrent };
    } finally {
      if (!handedOff) await cleanup();
    }
  }

  private reject(res: ServerResponse, status: number, code: NonNullable<LiveSketchResult['code']>, error: string): void {
    sendJson(res, status, { ok: false, code, error, state: null });
  }
}

const controllers = new WeakMap<HostFoundation['runtime'], LiveSketchHost>();
export function getLiveSketchHost(host: HostFoundation): LiveSketchHost {
  let controller = controllers.get(host.runtime);
  if (!controller) {
    controller = new LiveSketchHost(host);
    controllers.set(host.runtime, controller);
  }
  return controller;
}

export function getCurrentSketchState(runtime: HostFoundation['runtime']): LiveSketchState | null {
  return controllers.get(runtime)?.snapshot() ?? null;
}
