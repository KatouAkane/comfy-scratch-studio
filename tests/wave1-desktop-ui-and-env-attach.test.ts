import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  annotateDistroCandidatesTrust,
  EnvSecurityError,
  OperatorColdStartEnrollmentManager,
  verifyTrustedComfyLayout,
} from '../src/host/env-security.js';
import { buildPresetWorkspaceAst, type DiscoveredDistroCandidate } from '../src/shared/index.js';
import { StudioStore } from '../src/client/store/index.js';
import { ComfyScratchWorkbench } from '../src/client/scratch/ComfyScratchWorkbench.js';
import { SimpleModePanel } from '../src/client/scratch/SimpleModePanel.js';
import { TemplateLibraryPanel } from '../src/client/scratch/TemplateLibraryPanel.js';
import { searchCommands } from '../src/client/scratch/CommandPaletteModal.js';
import { formatDiagnosticForUi } from '../src/client/scratch/display-copy.js';
import { StoryboardTabsBar } from '../src/client/scratch/StoryboardTabsBar.js';
import { EnvironmentSetupDrawer } from '../src/client/drawers/EnvironmentSetupDrawer.js';
import {
  AUX_LAYOUT_STORAGE_KEY,
  clampDockStageHeight,
  clampPaletteWidth,
  clampStageWidth,
  COACH_MARK_STORAGE_KEY,
  GLOBAL_LAYOUT_STORAGE_KEY,
  readAuxLayoutState,
  readCoachMarkDone,
  readGlobalLayoutState,
  writeAuxLayoutState,
  writeCoachMarkDone,
  writeGlobalLayoutState,
} from '../src/client/scratch/workbench-layout.js';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function makeFakePortableDistro(rootDir: string): {
  readonly comfyCodeDir: string;
  readonly sharedDir: string;
  readonly mainPyPath: string;
  readonly candidate: DiscoveredDistroCandidate;
} {
  const comfyCodeDir = path.join(rootDir, 'ComfyUI');
  const sharedDir = path.join(comfyCodeDir, 'models');
  const customNodesDir = path.join(comfyCodeDir, 'custom_nodes', 'demo-node');
  const comfyPkgDir = path.join(comfyCodeDir, 'comfy');
  mkdirSync(customNodesDir, { recursive: true });
  mkdirSync(comfyPkgDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  const mainPyPath = path.join(comfyCodeDir, 'main.py');
  writeFileSync(
    mainPyPath,
    'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("ready")\n',
    'utf8',
  );
  writeFileSync(path.join(comfyPkgDir, '__init__.py'), '# comfy pkg\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'execution.py'), '# core execution\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'nodes.py'), '# core nodes\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'server.py'), '# core server\n', 'utf8');
  writeFileSync(path.join(comfyCodeDir, 'folder_paths.py'), '# core folder_paths\n', 'utf8');
  writeFileSync(path.join(customNodesDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {}\n', 'utf8');

  const candidate: DiscoveredDistroCandidate = {
    candidateId: 'distro_portable_demo',
    distroKind: 'akibanzu_launcher',
    labelZh: '秋叶绘世整合包 (Demo)',
    rootDir,
    comfyCodeDir,
    pythonExecPath: path.join(rootDir, 'python_embeded', 'python.exe'),
    pythonExists: false,
    primaryAssetRoot: comfyCodeDir,
    inPlaceAssetMode: true,
    extraModelConfigPath: null,
    extraModelRootsCount: 0,
    detectedTorchBackend: 'cuda',
    detectedTorchVersion: '2.7.0+cu128',
    recommendedHardwareProfile: 'cuda_nvidia',
    modelSummaryCount: 3,
  };
  return { comfyCodeDir, sharedDir, mainPyPath, candidate };
}

describe('Wave 1 Desktop UI Overhaul & BUG-1..6 Regressions', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('persists global and aux_pane layout states independently with clamping', () => {
    const storage = createMemoryStorage();
    expect(clampPaletteWidth(90)).toBe(204);
    expect(clampPaletteWidth(999)).toBe(380);
    expect(clampStageWidth(100)).toBe(280);
    expect(clampStageWidth(999)).toBe(620);
    expect(clampDockStageHeight(50)).toBe(180);

    writeGlobalLayoutState(
      {
        paletteCollapsed: true,
        paletteWidth: 312,
        stageCollapsed: true,
        stageWidth: 450,
        viewMode: 'blocks',
        focusCanvas: true,
      },
      storage,
    );
    writeAuxLayoutState(
      {
        dockStageHeight: 240,
        stageCollapsed: false,
        auxTab: 'preview',
      },
      storage,
    );
    writeCoachMarkDone(true, storage);

    expect(storage.map.has(GLOBAL_LAYOUT_STORAGE_KEY)).toBe(true);
    expect(storage.map.has(AUX_LAYOUT_STORAGE_KEY)).toBe(true);
    expect(storage.map.has(COACH_MARK_STORAGE_KEY)).toBe(true);

    expect(readGlobalLayoutState(storage, true)).toEqual({
      paletteCollapsed: true,
      paletteWidth: 312,
      stageCollapsed: true,
      stageWidth: 450,
      viewMode: 'blocks',
      focusCanvas: true,
    });
    expect(readAuxLayoutState(storage)).toEqual({
      dockStageHeight: 240,
      stageCollapsed: false,
      auxTab: 'preview',
    });
    expect(readCoachMarkDone(storage, true)).toBe(true);
  });

  it('removes permanent .cs-preset-strip and relocates .csrecipe.json export to TemplateLibrary & Ctrl+K (BUG-1 & BUG-2)', () => {
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {},
    });
    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).not.toContain('class="cs-preset-strip"');
    expect(wbHtml).toContain('cs-header-bar--wave1');
    expect(wbHtml).toContain('data-action="open-command-palette"');
    expect(wbHtml).toContain('data-action="toggle-stage-pane"');
    expect(wbHtml).toContain('仿真模式 · 不会生成真实图片');

    const tplHtml = renderToStaticMarkup(
      React.createElement(TemplateLibraryPanel, {
        store,
        snapshot: store.getSnapshot(),
        onBackToStudio: () => {},
      }),
    );
    expect(tplHtml).toContain('data-action="export-csrecipe"');
    expect(tplHtml).toContain('导出 .csrecipe.json');
    expect(tplHtml).not.toContain('class="cs-preset-card">导出 .csrecipe.json');

    const cmds = searchCommands('csrecipe', 'krea2');
    expect(cmds.some((c) => c.key === 'recipe')).toBe(true);
    store.dispose();
  });

  it('renders SimpleModePanel, inline redline fix button, and full-page Settings view (BUG-4 & BUG-5)', () => {
    const baseAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const brokenAst = {
      ...baseAst,
      blocks: {
        ...baseAst.blocks,
        vae_1: {
          ...baseAst.blocks.vae_1!,
          params: {
            ...baseAst.blocks.vae_1!.params,
            tileSize: 256,
          },
        },
      },
    };
    const store = new StudioStore({
      initialWorkspace: brokenAst,
      transport: {},
    });
    expect(store.getSnapshot().compiled.ok).toBe(false);

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).toContain('data-action="block-inline-fix"');
    expect(wbHtml).toContain('一键修正为 512/64');

    const simpleHtml = renderToStaticMarkup(
      React.createElement(SimpleModePanel, {
        store,
        snapshot: store.getSnapshot(),
        activeTier: 'balanced_864p',
        onExpandBlocks: () => {},
        onOpenTemplates: () => {},
      }),
    );
    expect(simpleHtml).toContain('data-action="switch-to-blocks-mode"');
    expect(simpleHtml).toContain('data-action="inline-fix-redline"');

    // Full-page Settings (wide) vs compact drawer (narrow) + dismissible BUG-5 error alert
    store.openEnvDrawer({ tab: 'existing' });
    (store as unknown as { env: { lastErrorZh: string | null }; emit(): void }).env = {
      ...store.getSnapshot().env,
      lastErrorZh: 'ComfyUI 安装目录缺少执行信任依据（外部附着模式可用）',
    };
    (store as unknown as { emit(): void }).emit();
    const fullSettingsHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
        fullPage: true,
      }),
    );
    expect(fullSettingsHtml).toContain('data-env-fullpage="true"');
    expect(fullSettingsHtml).toContain('cs-env-sidebar-nav');
    expect(fullSettingsHtml).toContain('← 返回工坊');
    expect(fullSettingsHtml).toContain('data-action="dismiss-env-error"');
    expect(fullSettingsHtml).not.toContain('cs-drawer-tabs--five');

    store.clearEnvError();
    expect(store.getSnapshot().env.lastErrorZh).toBeNull();
    store.dispose();
  });

  it('BUG-6: routes untrusted portable distros to zero-error external attach while preserving bare apply security and enabling explicit operator enrollment', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-wave1-bug6-'));
    tempDirs.push(tmp);
    const stateDir = path.join(tmp, 'host-state');
    const distroRoot = path.join(tmp, 'Qiuye-ComfyUI-Portable');
    const { comfyCodeDir, candidate } = makeFakePortableDistro(distroRoot);

    const trustContext = { hostStateDir: stateDir };

    // 1. Scan annotation flags untrusted portable distro as coldStartTrusted=false
    const annotated = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(annotated[0]?.coldStartTrusted).toBe(false);
    expect(annotated[0]?.coldStartTrustAnchor).toBe('untrusted_portable');

    // 2. Client EnvironmentStore.bindDiscoveredDistro routes untrusted portable to external attach (no comfyInstallDir / pythonExecPath!)
    const applyPayloads: Record<string, unknown>[] = [];
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {
        applyEnvironmentConfig: async (patch) => {
          applyPayloads.push(patch as Record<string, unknown>);
          return { ok: true };
        },
      },
    });
    const attached = await store.bindDiscoveredDistro(annotated[0]!);
    expect(attached).toBe(true);
    expect(applyPayloads).toHaveLength(1);
    expect(applyPayloads[0]).toMatchObject({
      simulatorMode: 'disabled',
      comfySharedDir: candidate.primaryAssetRoot,
      hardwareProfile: 'auto',
    });
    expect(applyPayloads[0]?.comfyInstallDir).toBeUndefined();
    expect(applyPayloads[0]?.pythonExecPath).toBeUndefined();
    store.dispose();

    // 3. Bare verifyTrustedComfyLayout STILL rejects untrusted portable dir with E_ENV_UNTRUSTED_ENTRYPOINT!
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext),
    ).rejects.toThrowError(EnvSecurityError);
    try {
      await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext);
    } catch (err) {
      expect((err as EnvSecurityError).code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');
    }

    // 4. Explicit two-step OperatorColdStartEnrollmentManager enforces userConfirmed + custom_nodes ack + token
    const manager = new OperatorColdStartEnrollmentManager({ trustContext });
    const ticket = await manager.prepareEnrollment({
      comfyInstallDir: distroRoot,
      comfySharedDir: comfyCodeDir,
    });
    expect(ticket.customNodeDirs).toEqual(['demo-node']);
    expect(ticket.riskWarningsZh.length).toBeGreaterThanOrEqual(2);

    const claimed = manager.claimConfirmationToken(ticket.ticketId);
    // Rejects wrong token
    await expect(
      manager.confirmAndEnroll({
        ticketId: ticket.ticketId,
        confirmationToken: 'wrong-token',
        userConfirmed: true,
        acknowledgeCustomNodes: true,
      }),
    ).rejects.toThrowError(EnvSecurityError);

    // Rejects unacknowledged custom_nodes
    await expect(
      manager.confirmAndEnroll({
        ticketId: ticket.ticketId,
        confirmationToken: claimed.confirmationToken,
        userConfirmed: true,
        acknowledgeCustomNodes: false,
      }),
    ).rejects.toThrowError(EnvSecurityError);

    // Succeeds when explicitly confirmed
    const enrolled = await manager.confirmAndEnroll({
      ticketId: ticket.ticketId,
      confirmationToken: claimed.confirmationToken,
      userConfirmed: true,
      acknowledgeCustomNodes: true,
    });
    expect(enrolled.customNodeCount).toBe(1);

    // 5. After explicit operator enrollment, live SHA-256 verification PASSES via host_trust_record!
    const verified = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext);
    expect(verified.entrypointTrustAnchor).toBe('host_trust_record');

    // Re-annotating scanned distro now marks it trusted!
    const reAnnotated = await annotateDistroCandidatesTrust([candidate], trustContext);
    expect(reAnnotated[0]?.coldStartTrusted).toBe(true);
    expect(reAnnotated[0]?.coldStartTrustAnchor).toBe('host_trust_record');

    // 6. Post-enrollment tampering of main.py is STILL caught & rejected!
    writeFileSync(path.join(comfyCodeDir, 'main.py'), '# tampered!\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustContext),
    ).rejects.toThrowError(EnvSecurityError);
  });

  it('Wave 1.1: neutralizes RX 9070 XT UI warnings on non-AMD GPUs, groups storyboard tools, and surfaces beginner guided learning', () => {
    const diag = {
      code: 'W_RX9070_SECOND_KSAMPLER_SLOW',
      severity: 'WARN',
      messageZh: 'RX 9070 XT 红线 2 标黄告警：已开启第二个采样阶段，组件换出可能导致耗时延长并伴随偶发 ROCm 死锁风险。',
    };
    const nvUi = formatDiagnosticForUi(diag, 'NVIDIA GeForce RTX 5070 Laptop GPU (8GB)');
    expect(nvUi.rawCode).toBe('W_RX9070_SECOND_KSAMPLER_SLOW');
    expect(nvUi.badgeZh).toBe('多卡二遍采样提示');
    expect(nvUi.messageZh).not.toContain('RX 9070 XT');
    expect(nvUi.messageZh).not.toContain('ROCm');

    const amdUi = formatDiagnosticForUi(diag, 'AMD Radeon RX 9070 XT (16GB)');
    expect(amdUi.messageZh).toContain('RX 9070 XT');

    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {},
    });
    const storyHtml = renderToStaticMarkup(
      React.createElement(StoryboardTabsBar, {
        store,
        snapshot: store.getSnapshot(),
        search: () => {},
        workshop: () => {},
      }),
    );
    expect(storyHtml).toContain('data-action="storyboard-tools-menu"');
    expect(storyHtml).toContain('分镜工具 ▾');

    const simpleHtml = renderToStaticMarkup(
      React.createElement(SimpleModePanel, {
        store,
        snapshot: store.getSnapshot(),
        activeTier: 'balanced_864p',
        promptBinding: {
          id: 'p1',
          key: 'text',
          label: '正向提示词',
          tags: false,
          value: '',
          editable: true,
        },
        onExpandBlocks: () => {},
        onLearnBlocksGuided: () => {},
        onOpenTemplates: () => {},
      }),
    );
    expect(simpleHtml).toContain('data-action="learn-blocks-guided"');
    expect(simpleHtml).toContain('data-starter-prompt="日系海边少女"');

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).toContain('data-action="toggle-learning-mode-toolbar"');
    expect(wbHtml).toContain('data-action="open-guided-tutorial"');
    expect(wbHtml).toContain('data-action="open-learning-quests"');
    store.dispose();
  });
});
