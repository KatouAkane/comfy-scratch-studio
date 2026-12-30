import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { DshWebRequestPeer, LiveConfigValue } from '../dsh-ambient.js';
import { DEFAULT_DSH_HOST_CAPABILITIES, type HostCapabilities } from '../shared/index.js';
import {
  createFileBackedHostStorageAdapter,
  type ComfyHostAdapter,
  type ComfyScratchSettings,
} from '../core/index.js';
import { type HostPluginRawConfig, type HostRuntimeDeps, liveValue } from './host-settings.js';
import { buildStagePopoutInfo } from './http-helpers.js';

/**
 * Thin DeepSeek Harness (Cordis + Schemastery) adapter implementing `ComfyHostAdapter`.
 * Keeps DSH native `.volatile()` settings, `requestRejection`, BrowserAuth popout, and `ctx.tools`
 * 100% backwards-compatible while sharing the single host-agnostic engine.
 */
export function createDshHostAdapter(
  ctx: Context,
  config?: HostPluginRawConfig,
  runtimeDeps?: HostRuntimeDeps,
): ComfyHostAdapter {
  const resolvedDshHome =
    runtimeDeps?.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const isIsolatedTestSandbox =
    Boolean(process.env.VITEST) && !runtimeDeps?.dshHome && !process.env.DSH_HOME;
  const stateStorageDir = runtimeDeps?.runtimeTempDir
    ? path.join(runtimeDeps.runtimeTempDir, 'plugin-state')
    : isIsolatedTestSandbox
      ? path.join(os.tmpdir(), `dsh-comfy-scratch-state-vitest-${process.pid}`)
      : path.join(resolvedDshHome, 'storages', 'comfy-scratch-state');
  const autoPersistentSharedDir =
    runtimeDeps?.runtimeTempDir || isIsolatedTestSandbox
      ? ''
      : path.join(resolvedDshHome, 'storages', 'comfy-scratch-shared');
  const persistState = !isIsolatedTestSandbox || Boolean(runtimeDeps?.runtimeTempDir);

  const readBaseSettings = (): Partial<ComfyScratchSettings> => {
    const raw = config ?? {};
    const out: Record<string, unknown> = {};
    const setStr = (key: keyof ComfyScratchSettings, v: LiveConfigValue<string> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'string') out[key] = resolved;
    };
    const setNum = (key: keyof ComfyScratchSettings, v: LiveConfigValue<number> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'number' && Number.isFinite(resolved)) out[key] = resolved;
    };
    const setBool = (key: keyof ComfyScratchSettings, v: LiveConfigValue<boolean> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'boolean') out[key] = resolved;
    };

    setStr('comfyBaseUrl', raw.comfyBaseUrl);
    setStr('comfyInstallDir', raw.comfyInstallDir);
    setStr('comfySharedDir', raw.comfySharedDir);
    const sim = liveValue(raw.simulatorMode);
    if (sim === 'disabled' || sim === 'rx9070xt_twin') out.simulatorMode = sim;
    const hw = liveValue(raw.hardwareProfile);
    if (hw === 'auto' || hw === 'cuda_nvidia' || hw === 'rocm_rx9070xt') out.hardwareProfile = hw;
    setStr('pythonExecPath', raw.pythonExecPath);
    const gate = liveValue(raw.defaultGateMode);
    if (gate === 'review_first' || gate === 'auto_run') out.defaultGateMode = gate;
    const tier = liveValue(raw.defaultTier);
    if (tier === 'safe_720p' || tier === 'balanced_864p' || tier === 'high_1080p') {
      out.defaultTier = tier;
    }
    setNum('watchdogSilentMs', raw.watchdogSilentMs);
    setNum('autoPurgeIdleMs', raw.autoPurgeIdleMs);
    setBool('belowNormalPriority', raw.belowNormalPriority);
    setBool('staticColdStartOnly', raw.staticColdStartOnly);
    setStr('githubMirrorPrefix', raw.githubMirrorPrefix);
    setStr('proxyUrl', raw.proxyUrl);
    setStr('civitaiApiKey', raw.civitaiApiKey);
    setStr('hfToken', raw.hfToken);
    setStr('cloudTrainerBaseUrl', raw.cloudTrainerBaseUrl);
    setStr('cloudTrainerApiKey', raw.cloudTrainerApiKey);
    return out as Partial<ComfyScratchSettings>;
  };

  const storage = createFileBackedHostStorageAdapter({
    stateDir: stateStorageDir,
    fallbackSharedDir: autoPersistentSharedDir,
    persistState,
    readBaseSettings,
  });

  const capabilities: HostCapabilities = runtimeDeps?.hostCapabilities ?? DEFAULT_DSH_HOST_CAPABILITIES;
  const requestPeers = new WeakMap<IncomingMessage, DshWebRequestPeer | undefined>();

  return {
    capabilities,
    storage,
    registerHttpPrefix(prefix, handler) {
      return ctx.webServer.register({
        kind: 'prefix',
        path: prefix,
        handler: async (req, res, peer) => {
          requestPeers.set(req, peer);
          try {
            await handler(req, res);
          } finally {
            requestPeers.delete(req);
          }
        },
      });
    },
    registerAgentTools(definitions) {
      const disposers = definitions.map((def) => ctx.tools.register(def));
      return () => {
        for (const dispose of disposers) {
          dispose();
        }
      };
    },
    authorizeRequest(req) {
      const legacyRequestRejection = ctx.connection?.requestRejection;
      if (typeof legacyRequestRejection === 'function') {
        const rejection = legacyRequestRejection.call(ctx.connection, { headers: req.headers });
        if (rejection !== undefined) {
          return { ok: false, status: rejection, reason: 'Unauthorized' };
        }
        return { ok: true };
      }

      const peer = requestPeers.get(req);
      if (peer && typeof peer === 'object' && !peer.signal?.aborted) {
        return { ok: true };
      }
      return { ok: false, status: 401, reason: 'Unauthorized' };
    },
    buildPopoutStageUrl(req) {
      const payload = buildStagePopoutInfo(ctx, req);
      return {
        url: payload.stageUrl ?? null,
        reason: payload.hintZh,
        payload,
      };
    },
    onExternalSettingsChange(listener) {
      return ctx.on('loader/volatile-update', listener);
    },
    onDispose(fn) {
      ctx.effect(() => () => fn());
    },
  };
}
