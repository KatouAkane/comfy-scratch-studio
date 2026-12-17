import type { HostServices } from './host-services.js';
import { getLiveSketchHost } from './live-sketch-host.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildPresetWorkspaceAst, isHardwareTierId, QUICK_STYLE_PRESETS } from '../../compiler/index.js';
import { type QuickStylePresetId, type ScratchWorkspaceAst } from '../../shared/index.js';
import { API_PREFIX } from '../host-settings.js';
import { sendJson, readJsonBody, isScratchWorkspaceCandidate, hydrateWorkspaceForInstalledKreaWeights } from '../http-helpers.js';

export async function serveWorkspaceRoutes(
  session: HostServices, req: IncomingMessage, res: ServerResponse, method: string, urlObj: URL,
): Promise<void> {
  const { pathname } = urlObj;
  const { state } = session;
  const {
    settings,
    setGateModeOnAst,
    schedulePersistWorkspace,
    refreshActiveWorkspaceAtCurrentRevision,
    broadcastSse,
    runtime,
  } = state;
  const {
    compileWorkspaceOnHost,
  } = session;

  if (method === 'GET' && pathname === `${API_PREFIX}/api/workspace`) {
    const snapshotAst =
      state.activeWorkspace.gateMode === state.authoritativeGateMode
        ? state.activeWorkspace
        : setGateModeOnAst(state.activeWorkspace, state.authoritativeGateMode);
    const snapshotRev = state.workspaceRevision;
    const hostCompiled = await compileWorkspaceOnHost(snapshotAst, { route: 'get_workspace' });
    sendJson(res, 200, {
      ok: true,
      workspace: hostCompiled.workspace,
      workspaceRevision: snapshotRev,
      gateMode: hostCompiled.workspace.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/gate-mode`) {
    const body = await readJsonBody(req);
    const rawMode = body.gateMode;
    if (rawMode !== 'review_first' && rawMode !== 'auto_run') {
      sendJson(res, 400, {
        ok: false,
        error: 'gateMode must be review_first or auto_run',
      });
      return;
    }
    const baseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : undefined;
    const candidateWs = isScratchWorkspaceCandidate(body.workspace)
      ? body.workspace
      : undefined;

    // W3R-02 [P0]: Conditional commit for protection-downgrading `auto_run` requests!
    // MUST validate baseline revision BEFORE mutating `authoritativeGateMode`, `gateModeEpoch`,
    // or `activeWorkspace`, AND re-validate after async compilation so stale `auto_run` can NEVER
    // revoke a confirmed `review_first` gate or emit any revoking SSE!
    if (rawMode === 'auto_run') {
      if (state.storyboard?.requiresCspackReview(candidateWs?.workspaceId)) {
        sendJson(res, 409, { ok: false, code: 'E_CSPACK_REVIEW_REQUIRED', gateMode: 'review_first' });
        return;
      }
      const staleBaseline =
        (baseRevision !== undefined && baseRevision !== state.workspaceRevision) ||
        (baseRevision === undefined && state.authoritativeGateMode === 'review_first');
      if (staleBaseline) {
        sendJson(res, 409, {
          ok: false,
          code: 'E_WORKSPACE_STALE_REVISION',
          error:
            baseRevision === undefined
              ? '降级为自动直出模式必须提供当前画布基线版本，已保留「先审积木再跑」安全门禁'
              : '安全门禁基线版本已过期，已拒绝降级为自动直出并保留当前门禁与画布',
          workspaceRevision: state.workspaceRevision,
          gateMode: state.authoritativeGateMode,
          workspace: state.activeWorkspace,
        });
        return;
      }
      const startRev = state.workspaceRevision;
      const startEpoch = state.gateModeEpoch;
      const preparedAutoAst = setGateModeOnAst(candidateWs ?? state.activeWorkspace, 'auto_run');
      const hostCompiled = await compileWorkspaceOnHost(preparedAutoAst, {
        route: 'gate_mode',
      });
      if (state.workspaceRevision !== startRev || state.gateModeEpoch !== startEpoch) {
        sendJson(res, 409, {
          ok: false,
          code: 'E_WORKSPACE_STALE_REVISION',
          error: '自动直出请求编译期间工作区或安全门禁已变更，已拒绝降级覆盖',
          workspaceRevision: state.workspaceRevision,
          gateMode: state.authoritativeGateMode,
          workspace: state.activeWorkspace,
        });
        return;
      }
      const gateChanged = state.authoritativeGateMode !== 'auto_run';
      state.authoritativeGateMode = 'auto_run';
      if (gateChanged) {
        state.gateModeEpoch += 1;
      }
      const committedRevision = schedulePersistWorkspace(
        setGateModeOnAst(hostCompiled.workspace, 'auto_run'),
      );
      const consistentAst = state.activeWorkspace;
      broadcastSse('workspace_updated', {
        workspace: consistentAst,
        workspaceRevision: committedRevision,
        gateMode: consistentAst.gateMode,
        compiled: hostCompiled.compiled,
        source: 'http_api',
      });
      sendJson(res, 200, {
        ok: true,
        workspace: consistentAst,
        workspaceRevision: committedRevision,
        gateMode: consistentAst.gateMode,
        workspaceConflict: false,
        compiled: hostCompiled.compiled,
      });
      return;
    }

    // W3-04 / W3R-02: Protection-upgrading `review_first` synchronously locks authoritative Host
    // gate & commits BEFORE any await so concurrent Agent generate requests immediately observe
    // review_first and any in-flight preset/auto_run compile detects the revision/gateEpoch bump!
    state.authoritativeGateMode = 'review_first';
    state.gateModeEpoch += 1;

    let workspaceConflict = false;
    let baseAstForGate = state.activeWorkspace;
    if (candidateWs) {
      if (baseRevision === undefined || baseRevision === state.workspaceRevision) {
        baseAstForGate = candidateWs;
      } else {
        workspaceConflict = true;
      }
    }
    const updatedAst = setGateModeOnAst(baseAstForGate, 'review_first');
    const committedRevision = schedulePersistWorkspace(updatedAst);
    const committedSnapshot = state.activeWorkspace;

    const hostCompiled = await compileWorkspaceOnHost(committedSnapshot, {
      route: 'gate_mode',
    });
    const compiledAst = setGateModeOnAst(hostCompiled.workspace, 'review_first');

    // Never pair `committedRevision` with a newer post-await `activeWorkspace`!
    if (state.workspaceRevision === committedRevision) {
      const consistentAst = refreshActiveWorkspaceAtCurrentRevision(compiledAst);
      broadcastSse('workspace_updated', {
        workspace: consistentAst,
        workspaceRevision: committedRevision,
        gateMode: consistentAst.gateMode,
        compiled: hostCompiled.compiled,
        source: 'http_api',
      });
      sendJson(res, 200, {
        ok: true,
        workspace: consistentAst,
        workspaceRevision: committedRevision,
        gateMode: consistentAst.gateMode,
        workspaceConflict,
        compiled: hostCompiled.compiled,
      });
      return;
    }

    // A newer commit superseded `committedRevision` during async compile:
    // return this transition's exact consistent snapshot without emitting an out-of-order SSE.
    sendJson(res, 200, {
      ok: true,
      workspace: compiledAst,
      workspaceRevision: committedRevision,
      gateMode: compiledAst.gateMode,
      workspaceConflict,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'PUT' && pathname === `${API_PREFIX}/api/workspace`) {
    const body = await readJsonBody(req);
    if (body.action === 'configure_live_sketch') {
      getLiveSketchHost(state).configure(req, res, body);
      return;
    }
    const candidate = body.workspace;
    if (!isScratchWorkspaceCandidate(candidate)) {
      sendJson(res, 400, { ok: false, error: 'Invalid ScratchWorkspaceAst payload' });
      return;
    }
    const baseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : undefined;
    if (baseRevision !== undefined && baseRevision !== state.workspaceRevision) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '工作区版本已过期，已拒绝旧写入覆盖当前画布',
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspace: state.activeWorkspace,
      });
      return;
    }
    const revBeforeCompile = state.workspaceRevision;
    const gateEpochBeforeCompile = state.gateModeEpoch;
    // W3R-03: Unversioned legacy PUTs may NEVER change authoritative Host gateMode!
    const locked = state.storyboard?.requiresCspackReview(candidate.workspaceId) === true;
    const preparedCandidate = locked ? setGateModeOnAst(candidate, 'review_first') :
      baseRevision === undefined ? setGateModeOnAst(candidate, state.authoritativeGateMode) : candidate;
    const hostCompiled = await compileWorkspaceOnHost(preparedCandidate, {
      route: 'put_workspace',
    });
    if (
      state.workspaceRevision !== revBeforeCompile ||
      state.gateModeEpoch !== gateEpochBeforeCompile
    ) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '写入期间工作区或门禁已被更新，已拒绝过期写入',
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspace: state.activeWorkspace,
      });
      return;
    }
    const gated = locked || state.storyboard?.requiresCspackReview(hostCompiled.workspace.workspaceId) ?
      setGateModeOnAst(hostCompiled.workspace, 'review_first') : hostCompiled.workspace;
    if ((baseRevision !== undefined || locked) && gated.gateMode !== state.authoritativeGateMode) {
      state.authoritativeGateMode = gated.gateMode;
      state.gateModeEpoch += 1;
    }
    const nextRev = schedulePersistWorkspace(gated);
    const committedAst = state.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    sendJson(res, 200, {
      ok: true,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/preset`) {
    const body = await readJsonBody(req);
    const rawPresetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
    const explicitTier = isHardwareTierId(body.tier) ? body.tier : undefined;
    const baseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : undefined;

    if (baseRevision !== undefined && baseRevision !== state.workspaceRevision) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '预设切换基线版本已过期，已保留当前工作区与门禁',
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspace: state.activeWorkspace,
      });
      return;
    }

    const startRev = state.workspaceRevision;
    const startGateEpoch = state.gateModeEpoch;

    if (rawPresetId && Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, rawPresetId)) {
      const builtInId = rawPresetId as QuickStylePresetId;
      const tier = explicitTier ?? QUICK_STYLE_PRESETS[builtInId].defaultTier ?? settings.defaultTier;
      const expanded = hydrateWorkspaceForInstalledKreaWeights(
        buildPresetWorkspaceAst(builtInId, {
          gateMode: state.authoritativeGateMode,
          tier,
        }),
        runtime.queueScheduler.resolveEffectiveSharedDirSync(),
        settings.simulatorMode,
      );
      const hostCompiled = await compileWorkspaceOnHost(expanded, {
        route: 'preset_builtin',
        presetId: builtInId,
      });
      if (state.workspaceRevision !== startRev || state.gateModeEpoch !== startGateEpoch) {
        sendJson(res, 409, {
          ok: false,
          code: 'E_WORKSPACE_STALE_REVISION',
          error: '预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
          workspaceRevision: state.workspaceRevision,
          gateMode: state.authoritativeGateMode,
          workspace: state.activeWorkspace,
        });
        return;
      }
      const nextRev = schedulePersistWorkspace(
        setGateModeOnAst(hostCompiled.workspace, state.authoritativeGateMode),
      );
      const committedAst = state.activeWorkspace;
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled: hostCompiled.compiled,
      });
      sendJson(res, 200, {
        ok: true,
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled: hostCompiled.compiled,
      });
      return;
    }

    if (rawPresetId) {
      const customRecord = await runtime.presetLibrary.findPreset(rawPresetId);
      if (customRecord) {
        if (state.workspaceRevision !== startRev || state.gateModeEpoch !== startGateEpoch) {
          sendJson(res, 409, {
            ok: false,
            code: 'E_WORKSPACE_STALE_REVISION',
            error: '自定义预设加载期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
            workspaceRevision: state.workspaceRevision,
            gateMode: state.authoritativeGateMode,
            workspace: state.activeWorkspace,
          });
          return;
        }
        const instantiated = hydrateWorkspaceForInstalledKreaWeights(
          runtime.presetLibrary.instantiateWorkspace(customRecord, {
            currentGateMode: state.authoritativeGateMode,
            ...(explicitTier ? { tierOverride: explicitTier } : {}),
          }),
          runtime.queueScheduler.resolveEffectiveSharedDirSync(),
          settings.simulatorMode,
        );
        const hostCompiled = await compileWorkspaceOnHost(instantiated, {
          route: 'preset_custom',
          presetId: rawPresetId,
        });
        if (state.workspaceRevision !== startRev || state.gateModeEpoch !== startGateEpoch) {
          sendJson(res, 409, {
            ok: false,
            code: 'E_WORKSPACE_STALE_REVISION',
            error: '自定义预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
            workspaceRevision: state.workspaceRevision,
            gateMode: state.authoritativeGateMode,
            workspace: state.activeWorkspace,
          });
          return;
        }
        const nextRev = schedulePersistWorkspace(
          setGateModeOnAst(hostCompiled.workspace, state.authoritativeGateMode),
        );
        const committedAst = state.activeWorkspace;
        broadcastSse('workspace_updated', {
          workspace: committedAst,
          workspaceRevision: nextRev,
          gateMode: committedAst.gateMode,
          compiled: hostCompiled.compiled,
        });
        sendJson(res, 200, {
          ok: true,
          workspace: committedAst,
          workspaceRevision: nextRev,
          gateMode: committedAst.gateMode,
          compiled: hostCompiled.compiled,
        });
        return;
      }
    }

    sendJson(res, 400, { ok: false, error: 'Unknown quick or custom style presetId' });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/presets`) {
    const customPresets = await runtime.presetLibrary.listPresets();
    sendJson(res, 200, {
      ok: true,
      customPresets,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/save`) {
    const body = await readJsonBody(req);
    const labelZh = typeof body.labelZh === 'string' ? body.labelZh : '';
    const summaryZh = typeof body.summaryZh === 'string' ? body.summaryZh : undefined;
    const presetId = typeof body.presetId === 'string' ? body.presetId : undefined;
    const baseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : undefined;
    const revAtStart = state.workspaceRevision;
    const epochAtStart = state.gateModeEpoch;
    const candidateWs = isScratchWorkspaceCandidate(body.workspace)
      ? body.workspace
      : state.activeWorkspace;

    const saved = await runtime.presetLibrary.savePreset({
      workspace: candidateWs,
      labelZh,
      ...(summaryZh !== undefined ? { summaryZh } : {}),
      ...(presetId !== undefined ? { presetId } : {}),
    });

    broadcastSse('presets_updated', {
      customPresets: saved.allPresets,
    });

    // W3R-03: Check workspace revision & gateEpoch BEFORE stamping AND again right BEFORE final commit!
    // If another edit/gate change arrived while saving or compiling, keep the saved preset library entry
    // WITHOUT clobbering the newer activeWorkspace!
    const baselineMatchedBeforeStamp =
      (baseRevision === undefined || baseRevision === state.workspaceRevision) &&
      state.workspaceRevision === revAtStart &&
      state.gateModeEpoch === epochAtStart;

    if (!baselineMatchedBeforeStamp) {
      sendJson(res, 200, {
        ok: true,
        created: saved.created,
        preset: saved.preset,
        customPresets: saved.allPresets,
        workspace: state.activeWorkspace,
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspaceStampSkipped: true,
      });
      return;
    }

    const revBeforeCompile = state.workspaceRevision;
    const epochBeforeCompile = state.gateModeEpoch;
    const rootHat = state.activeWorkspace.blocks[state.activeWorkspace.rootHatId];
    const stampedWorkspace: ScratchWorkspaceAst = rootHat
      ? {
          ...state.activeWorkspace,
          title: saved.preset.labelZh,
          blocks: {
            ...state.activeWorkspace.blocks,
            [state.activeWorkspace.rootHatId]: {
              ...rootHat,
              params: {
                ...rootHat.params,
                presetId: saved.preset.presetId,
              },
            },
          },
          updatedAt: new Date().toISOString(),
        }
      : state.activeWorkspace;
    const hostCompiled = await compileWorkspaceOnHost(stampedWorkspace, {
      route: 'presets_save',
    });
    if (state.workspaceRevision !== revBeforeCompile || state.gateModeEpoch !== epochBeforeCompile) {
      sendJson(res, 200, {
        ok: true,
        created: saved.created,
        preset: saved.preset,
        customPresets: saved.allPresets,
        workspace: state.activeWorkspace,
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspaceStampSkipped: true,
      });
      return;
    }

    const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
    const committedAst = state.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    sendJson(res, 200, {
      ok: true,
      created: saved.created,
      preset: saved.preset,
      customPresets: saved.allPresets,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/delete`) {
    const body = await readJsonBody(req);
    const presetId = typeof body.presetId === 'string' ? body.presetId : '';
    const removed = await runtime.presetLibrary.deletePreset(presetId);
    const revBeforeCompile = state.workspaceRevision;
    const epochBeforeCompile = state.gateModeEpoch;
    const rootHat = state.activeWorkspace.blocks[state.activeWorkspace.rootHatId];
    let updatedWorkspaceOnDelete: ScratchWorkspaceAst | undefined;
    let updatedRevisionOnDelete: number | undefined;
    if (rootHat && rootHat.params.presetId === removed.deleted.presetId) {
      const clearedWs: ScratchWorkspaceAst = {
        ...state.activeWorkspace,
        blocks: {
          ...state.activeWorkspace.blocks,
          [state.activeWorkspace.rootHatId]: {
            ...rootHat,
            params: {
              ...rootHat.params,
              presetId: '',
            },
          },
        },
        updatedAt: new Date().toISOString(),
      };
      const hostCompiled = await compileWorkspaceOnHost(clearedWs, {
        route: 'presets_delete',
      });
      if (state.workspaceRevision === revBeforeCompile && state.gateModeEpoch === epochBeforeCompile) {
        updatedRevisionOnDelete = schedulePersistWorkspace(hostCompiled.workspace);
        updatedWorkspaceOnDelete = state.activeWorkspace;
        broadcastSse('workspace_updated', {
          workspace: updatedWorkspaceOnDelete,
          workspaceRevision: updatedRevisionOnDelete,
          gateMode: updatedWorkspaceOnDelete.gateMode,
          compiled: hostCompiled.compiled,
        });
      }
    }
    broadcastSse('presets_updated', {
      customPresets: removed.allPresets,
    });
    sendJson(res, 200, {
      ok: true,
      deletedPresetId: removed.deleted.presetId,
      customPresets: removed.allPresets,
      ...(updatedWorkspaceOnDelete ? { workspace: updatedWorkspaceOnDelete } : {}),
      ...(updatedRevisionOnDelete !== undefined
        ? { workspaceRevision: updatedRevisionOnDelete }
        : {}),
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
}
