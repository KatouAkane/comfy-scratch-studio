import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EnvSecurityError,
  OperatorColdStartEnrollmentManager,
  annotateDistroCandidatesTrust,
  verifyTrustedComfyLayout,
} from '../src/host/index.js';
import { createEnvironmentTools } from '../src/host/tools/environment.js';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import { StudioStore } from '../src/client/store/index.js';
import type { DiscoveredDistroCandidate } from '../src/shared/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeStaticComfyWithWebsocketNode(rootDir: string): {
  readonly comfyCodeDir: string;
  readonly candidate: DiscoveredDistroCandidate;
} {
  const comfyCodeDir = path.join(rootDir, 'ComfyUI');
  mkdirSync(path.join(comfyCodeDir, 'comfy'), { recursive: true });
  mkdirSync(path.join(comfyCodeDir, 'comfy_execution'), { recursive: true });
  mkdirSync(path.join(comfyCodeDir, 'custom_nodes'), { recursive: true });
  mkdirSync(path.join(comfyCodeDir, 'models', 'checkpoints'), { recursive: true });

  writeFileSync(
    path.join(comfyCodeDir, 'main.py'),
    'import execution\nimport server\nimport folder_paths\n# vanilla comfy\n',
    'utf8',
  );
  writeFileSync(path.join(comfyCodeDir, 'execution.py'), 'class PromptExecutor: pass\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'server.py'), 'class PromptServer: pass\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'nodes.py'), 'NODE_CLASS_MAPPINGS = {}\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'folder_paths.py'), 'base_path = "."\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'comfy', '__init__.py'), '# comfy\n', 'utf8');
  writeFileSync(
    path.join(comfyCodeDir, 'custom_nodes', 'websocket_image_save.py'),
    'class SaveImageWebsocket:\n    pass\n',
    'utf8',
  );

  const candidate: DiscoveredDistroCandidate = {
    candidateId: 'static_comfy_0',
    distroKind: 'dsh_managed_venv',
    labelZh: '本机 ComfyUI (静态配置)',
    rootDir,
    comfyCodeDir,
    pythonExecPath: path.join(rootDir, 'python.exe'),
    pythonExists: false,
    primaryAssetRoot: comfyCodeDir,
    inPlaceAssetMode: true,
    detectedTorchBackend: 'cuda',
    detectedTorchVersion: '2.11.0+cu128',
    modelSummaryCount: 0,
    extraModelRootsCount: 0,
    extraModelConfigPath: null,
    recommendedHardwareProfile: 'cuda_nvidia',
  };
  return { comfyCodeDir, candidate };
}

describe('v0.4.7 Zero-Whitelist Operator Enrollment Closure (DSH / AGY / Standalone / Agent Tools)', () => {
  it('flags host_static_config with unverified websocket_image_save.py as needing explicit operator enrollment, enrolls cleanly, and detects post-update drift', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-v047-enroll-'));
    tempDirs.push(tmp);
    const stateDir = path.join(tmp, 'host-state');
    const { comfyCodeDir, candidate } = makeStaticComfyWithWebsocketNode(tmp);
    const trustContext = {
      hostStateDir: stateDir,
      hostConfiguredInstallDir: comfyCodeDir,
    };

    // 1. Zero-whitelist: static config WITH unverified websocket_image_save.py must NOT claim coldStartTrusted=true!
    const initial = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(initial[0]?.coldStartTrusted).toBe(false);
    expect(initial[0]?.coldStartTrustAnchor).toBe('host_static_config');
    expect(initial[0]?.coldStartNoticeZh).toContain('websocket_image_save.py');

    // Bare verifyTrustedComfyLayout STILL refuses without explicit operator confirmation (security invariant untouched)
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext),
    ).rejects.toThrowError(EnvSecurityError);

    // 2. Two-step explicit operator enrollment signs main.py + websocket_image_save.py cleanly
    const manager = new OperatorColdStartEnrollmentManager({ trustContext });
    const ticket = await manager.prepareEnrollment({
      comfyInstallDir: comfyCodeDir,
      comfySharedDir: comfyCodeDir,
    });
    expect(ticket.customNodeFiles).toEqual(['websocket_image_save.py']);
    const claim = manager.claimConfirmationToken(ticket.ticketId);
    const enrolled = await manager.confirmAndEnroll({
      ticketId: ticket.ticketId,
      confirmationToken: claim.confirmationToken,
      userConfirmed: true,
      acknowledgeCustomNodes: true,
    });
    expect(enrolled.customNodeCount).toBe(1);

    // 3. Immediately verified & annotated as trusted via host_trust_record
    const verified = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext);
    expect(verified.entrypointTrustAnchor).toBe('host_trust_record');
    const afterEnroll = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(afterEnroll[0]?.coldStartTrusted).toBe(true);
    expect(afterEnroll[0]?.coldStartTrustAnchor).toBe('host_trust_record');

    // 4. Simulate future ComfyUI update (main.py edited) -> drift detected immediately (<2ms)!
    writeFileSync(
      path.join(comfyCodeDir, 'main.py'),
      'import execution\nimport server\nimport folder_paths\n# updated comfy v0.48\n',
      'utf8',
    );
    const afterUpdate = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(afterUpdate[0]?.coldStartTrusted).toBe(false);
    expect(afterUpdate[0]?.coldStartTrustAnchor).toBe('host_trust_record');
    expect(afterUpdate[0]?.coldStartNoticeZh).toContain('main.py');

    // 5. Re-enrollment refreshes persisted SHA-256 credentials atomically and restores cold-start trust!
    const ticket2 = await manager.prepareEnrollment({
      comfyInstallDir: comfyCodeDir,
      comfySharedDir: comfyCodeDir,
    });
    const claim2 = manager.claimConfirmationToken(ticket2.ticketId);
    await manager.confirmAndEnroll({
      ticketId: ticket2.ticketId,
      confirmationToken: claim2.confirmationToken,
      userConfirmed: true,
      acknowledgeCustomNodes: true,
    });
    const reVerified = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext);
    expect(reVerified.entrypointTrustAnchor).toBe('host_trust_record');
    const afterReEnroll = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(afterReEnroll[0]?.coldStartTrusted).toBe(true);
  });

  it('auto-opens operator confirmation card on E_ENV_UNTRUSTED_ENTRYPOINT from bindDiscoveredDistro & applyManualEnvironmentPaths and respects staticColdStartOnly', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-v047-client-'));
    tempDirs.push(tmp);
    const { comfyCodeDir, candidate } = makeStaticComfyWithWebsocketNode(tmp);
    const preparedCalls: Array<Record<string, unknown>> = [];

    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {
        applyEnvironmentConfig: async () => ({
          ok: false,
          error:
            '首次登记检测到缺少独立授权依据的单文件扩展「custom_nodes/websocket_image_save.py」',
        }),
        prepareColdStartEnroll: async (params) => {
          preparedCalls.push(params as Record<string, unknown>);
          return {
            ok: true,
            ticket: {
              ticketId: 'enroll_auto_1',
              installRootDir: comfyCodeDir,
              comfyCodeDir,
              mainPyPath: path.join(comfyCodeDir, 'main.py'),
              pythonExecPath: null,
              comfySharedDir: comfyCodeDir,
              customNodeDirs: [],
              customNodeFiles: ['websocket_image_save.py'],
              riskWarningsZh: ['test warning'],
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          };
        },
      },
    });

    // Even if user was on 'inspect' tab, hitting websocket_image_save.py error auto-opens the confirmation card on 'existing' tab!
    store.setEnvTab('inspect');
    await store.bindDiscoveredDistro({ ...candidate, coldStartTrusted: true });
    expect(preparedCalls).toHaveLength(1);
    expect(store.getSnapshot().env.activeTab).toBe('existing');
    expect(store.getSnapshot().env.enrollmentTicket?.ticketId).toBe('enroll_auto_1');

    // Manual path apply also auto-recovers into enrollment confirmation card
    store.dismissEnrollmentTicket();
    store.setEnvTab('inspect');
    await store.applyManualEnvironmentPaths({
      comfyInstallDir: comfyCodeDir,
      comfySharedDir: comfyCodeDir,
    });
    expect(preparedCalls).toHaveLength(2);
    expect(store.getSnapshot().env.activeTab).toBe('existing');
    expect(store.getSnapshot().env.enrollmentTicket?.ticketId).toBe('enroll_auto_1');
    store.dispose();
  });

  it('surfaces coldStart trust state in comfy_env_setup scan_existing output for external model agents', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-v047-agent-'));
    tempDirs.push(tmp);
    const { candidate } = makeStaticComfyWithWebsocketNode(tmp);
    const { envSetupTool } = createEnvironmentTools({
      getWorkspace: () => buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      setWorkspace: () => {},
      settings: { simulatorMode: 'rx9070xt_twin' } as never,
      scanLocalDistros: async () => [
        {
          ...candidate,
          coldStartTrusted: false,
          coldStartTrustAnchor: 'host_static_config',
        },
      ],
    } as never);

    const res = (await envSetupTool.execute(
      { action: 'scan_existing' },
      { signal: new AbortController().signal } as never,
    )) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect(String(res.summaryZh)).toContain('人工授权确认');
    const blocks = envSetupTool.output.render({ action: 'scan_existing' }, res);
    const renderedText = blocks
      .map((b: { readonly type?: string; readonly text?: string }) => (typeof b.text === 'string' ? b.text : ''))
      .join('\n');
    expect(renderedText).toContain('coldStart=needs_operator_enroll(host_static_config)');
  });
});
