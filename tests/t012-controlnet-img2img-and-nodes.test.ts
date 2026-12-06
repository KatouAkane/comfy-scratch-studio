import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import {
  ComfyScratchWorkbench,
  EnvironmentSetupDrawer,
  StudioStore,
  autoFixGuardrailDiagnostics,
  insertBlockAfter,
  setWorkspaceHardwareTier,
  updateBlockParam,
} from '../src/client/index.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import {
  apply as applyHostPlugin,
  buildTorchPinConstraintAndFilteredReqs,
  createHostRuntime,
  createHostSettingsReader,
  CustomNodeError,
  CustomNodeManager,
  formatShortGpuBadgeLabel,
  parseNvidiaSmiGpuOutput,
  registerComfyAgentTools,
} from '../src/host/index.js';
import {
  BUILTIN_TWIN_GPU_PROFILES,
  CURATED_BASE_MODEL_PACKS,
  CURATED_CUSTOM_NODE_PACKS,
  SANDBOX_DISPLAY_NAME_ZH,
  buildCustomTwinGpuProfile,
  buildPresetWorkspaceAst,
} from '../src/shared/index.js';
import {
  CustomNodeSimulator,
  encodeDeterministicPng,
  Rx9070XtSimulator,
} from '../src/simulator/index.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    await fn?.();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('T012: Hybrid ControlNet + Img2Img + Safe Face Detailer, Custom Node Manager & Extensible Twin GPUs', () => {
  it('compiles Img2Img, official Canny ControlNet & 3-mode Face Detailer while enforcing Redlines 1 & 2 and one-click autoFix', async () => {
    let ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      tier: 'balanced_864p',
    });

    // 1. Insert ControlNet Guidance (canny_native, 0 custom_nodes needed)
    const cnInserted = insertBlockAfter(ws, 'controlnet_guidance', 'prompt_pos_1', {
      params: {
        imagePath: 'pose_sketch.png',
        controlNetName: 'controlnet-union-sdxl-promax.safetensors',
        preprocessor: 'canny_native',
        strength: 0.85,
      },
    });
    expect(cnInserted.ok).toBe(true);
    if (!cnInserted.ok) return;
    ws = cnInserted.ast;
    const cnId = cnInserted.blockId!;

    // 2. Insert Img2Img Reference Image
    const imgInserted = insertBlockAfter(ws, 'image_load_img2img', 'latent_1', {
      params: {
        imagePath: 'draft_color.png',
        denoise: 0.58,
      },
    });
    expect(imgInserted.ok).toBe(true);
    if (!imgInserted.ok) return;
    ws = imgInserted.ast;

    // 3. Insert Face Detailer in `zero_sampler_enhance` mode -> MUST pass balanced_864p with 0 extra KSampler!
    const detInserted = insertBlockAfter(ws, 'detailer_face_refine', 'vae_1', {
      params: {
        engineMode: 'zero_sampler_enhance',
        focusPreset: 'portrait_upper_center',
        featherPx: 24,
      },
    });
    expect(detInserted.ok).toBe(true);
    if (!detInserted.ok) return;
    ws = detInserted.ast;
    const detId = detInserted.blockId!;

    const compiledBalanced = compileWorkspaceAst(ws);
    expect(compiledBalanced.ok).toBe(true);
    expect(compiledBalanced.diagnostics.filter((d) => d.severity === 'BLOCK')).toEqual([]);

    const nodes = Object.values(compiledBalanced.comfyPrompt!);
    const samplerNodes = nodes.filter((n) => n.class_type === 'KSampler');
    expect(samplerNodes.length).toBe(1);
    expect(samplerNodes[0]!.inputs.denoise).toBeCloseTo(0.58, 4);
    expect(nodes.some((n) => n.class_type === 'Canny')).toBe(true);
    expect(nodes.some((n) => n.class_type === 'ControlNetLoader')).toBe(true);
    expect(nodes.some((n) => n.class_type === 'ControlNetApplyAdvanced')).toBe(true);
    expect(nodes.some((n) => n.class_type === 'VAEEncode')).toBe(true);
    expect(nodes.some((n) => n.class_type === 'ImageCrop')).toBe(true);
    expect(nodes.some((n) => n.class_type === 'ImageCompositeMasked')).toBe(true);

    // 4. Reject non-.safetensors ControlNet weight (.pth / .ckpt)
    const badCnWs = updateBlockParam(ws, cnId, 'controlNetName', 'unsafe_controlnet.pth');
    const badCnCompiled = compileWorkspaceAst(badCnWs);
    expect(badCnCompiled.ok).toBe(false);
    expect(badCnCompiled.diagnostics.some((d) => d.code === 'E_SLOT_TYPE_MISMATCH')).toBe(true);

    // 5. Reject openpose_dw when comfyui_controlnet_aux is known uninstalled, and autoFix back to canny_native
    const auxPrepWs = updateBlockParam(ws, cnId, 'preprocessor', 'openpose_dw');
    const blockedAux = compileWorkspaceAst(auxPrepWs, { installedCustomNodeIds: [] });
    expect(blockedAux.ok).toBe(false);
    const fixedAuxWs = autoFixGuardrailDiagnostics(auxPrepWs, blockedAux.diagnostics);
    expect(fixedAuxWs.blocks[cnId]!.params.preprocessor).toBe('canny_native');
    expect(compileWorkspaceAst(fixedAuxWs, { installedCustomNodeIds: [] }).ok).toBe(true);
    // When controlnet_aux IS installed, openpose_dw compiles to DWPreprocessor!
    const enabledAuxCompiled = compileWorkspaceAst(auxPrepWs, {
      installedCustomNodeIds: ['comfyui_controlnet_aux'],
    });
    expect(enabledAuxCompiled.ok).toBe(true);
    expect(
      Object.values(enabledAuxCompiled.comfyPrompt!).some((n) => n.class_type === 'DWPreprocessor'),
    ).toBe(true);

    // 6. Redline 2 on `native_crop_512`: blocked on balanced_864p -> autoFix switches to `zero_sampler_enhance`;
    //    allowed on `high_1080p` with `VAEDecodeTiled 512/64` (Redline 1) + `W_RX9070_SECOND_KSAMPLER_SLOW` WARN!
    const nativeRedrawBalanced = updateBlockParam(ws, detId, 'engineMode', 'native_crop_512');
    const blockedRedraw = compileWorkspaceAst(nativeRedrawBalanced);
    expect(blockedRedraw.ok).toBe(false);
    expect(
      blockedRedraw.diagnostics.some((d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER'),
    ).toBe(true);

    const autoFixedDetailer = autoFixGuardrailDiagnostics(
      nativeRedrawBalanced,
      blockedRedraw.diagnostics,
    );
    expect(autoFixedDetailer.blocks[detId]!.params.engineMode).toBe('zero_sampler_enhance');
    expect(compileWorkspaceAst(autoFixedDetailer).ok).toBe(true);

    const highTierRedraw = setWorkspaceHardwareTier(nativeRedrawBalanced, 'high_1080p');
    const compiledHighRedraw = compileWorkspaceAst(highTierRedraw);
    expect(compiledHighRedraw.ok).toBe(true);
    expect(
      compiledHighRedraw.diagnostics.some(
        (d) => d.code === 'W_RX9070_SECOND_KSAMPLER_SLOW' && d.severity === 'WARN',
      ),
    ).toBe(true);
    const highNodes = Object.values(compiledHighRedraw.comfyPrompt!);
    expect(highNodes.filter((n) => n.class_type === 'VAEDecode').length).toBe(0);
    const tiledDecodes = highNodes.filter((n) => n.class_type === 'VAEDecodeTiled');
    expect(tiledDecodes.length).toBe(2);
    for (const td of tiledDecodes) {
      expect(td.inputs.tile_size).toBe(512);
      expect(td.inputs.overlap).toBe(64);
    }

    // 7. Mutual exclusion between Img2Img and Inpaint Mask
    const conflictInpaint = insertBlockAfter(ws, 'image_load_inpaint_mask', 'latent_1', {
      params: { imagePath: 'inpaint.png' },
    });
    if (conflictInpaint.ok) {
      const conflictCompiled = compileWorkspaceAst(conflictInpaint.ast);
      expect(conflictCompiled.ok).toBe(false);
      expect(conflictCompiled.diagnostics.some((d) => d.code === 'E_SLOT_TYPE_MISMATCH')).toBe(
        true,
      );
    }
  });

  it('rejects disguised SVG/HTML on POST /api/media/upload-input (415), freezes immutable snapshots, and runs end-to-end + external upload binding', async () => {
    const tempDir = await makeTempDir('t012-upload-');
    const sharedDir = path.join(tempDir, 'shared');
    await mkdir(path.join(sharedDir, 'input'), { recursive: true });

    let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null =
      null;
    const fakeConfig = {
      simulatorMode: 'rx9070xt_twin' as const,
      comfySharedDir: sharedDir,
    };
    const fakeCtx = {
      config: fakeConfig,
      webServer: {
        register(spec: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          registeredHandler = spec.handler;
          return () => {
            registeredHandler = null;
          };
        },
      },
      connection: {
        requestRejection: () => undefined,
      },
      tools: {
        register: () => () => {},
      },
      on: () => () => {},
      effect(fn: () => void | (() => void)) {
        const dispose = fn();
        if (dispose) cleanupCallbacks.push(dispose);
        return () => dispose?.();
      },
      get: () => undefined,
    } as unknown as Context;

    applyHostPlugin(fakeCtx, fakeConfig as never);
    expect(registeredHandler).not.toBeNull();

    const srv: Server = createServer((req, res) => {
      void registeredHandler!(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupCallbacks.push(
      () => new Promise<void>((resolve) => srv.close(() => resolve())),
    );
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/comfy-scratch`;

    // 1. Disguised SVG payload MUST be rejected with 415!
    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
      'utf8',
    ).toString('base64');
    const svgResp = await fetch(`${base}/api/media/upload-input`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ filename: 'evil.png', dataBase64: svgPayload }),
    });
    expect(svgResp.status).toBe(415);

    // 2. Valid deterministic PNG upload succeeds (200), freezes snapshot, and serves via /api/media/view?type=input
    const validPng = encodeDeterministicPng({
      width: 64,
      height: 64,
      step: 4,
      totalSteps: 12,
      seed: 101,
      arch: 'illustrious',
    });
    const okResp = await fetch(`${base}/api/media/upload-input`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        filename: 'character_sketch.png',
        dataBase64: validPng.toString('base64'),
      }),
    });
    expect(okResp.status).toBe(200);
    const uploaded = (await okResp.json()) as {
      ok: boolean;
      relativePath: string;
      frozenRelPath: string;
      viewUrl: string;
      width: number;
      height: number;
    };
    expect(uploaded.ok).toBe(true);
    expect(uploaded.width).toBe(64);
    expect(uploaded.frozenRelPath).toContain('_frozen_masks/');

    const viewResp = await fetch(`${base.replace('/comfy-scratch', '')}/${uploaded.viewUrl}`);
    expect(viewResp.status).toBe(200);
    expect(viewResp.headers.get('content-type')).toBe('image/png');

    // 3. External unmanaged instance uploads frozen Img2Img + ControlNet images via POST /upload/image!
    const externalSim = new Rx9070XtSimulator({ stepIntervalMs: 2 });
    const extInfo = await externalSim.start();
    cleanupCallbacks.push(() => externalSim.stop());

    const extShared = path.join(tempDir, 'ext-shared');
    await mkdir(path.join(extShared, 'input'), { recursive: true });
    await writeFile(path.join(extShared, 'input', 'ref_img.png'), validPng);
    await writeFile(path.join(extShared, 'input', 'cn_edge.png'), validPng);

    const extSettings = createHostSettingsReader({
      simulatorMode: 'disabled',
      comfyBaseUrl: extInfo.baseUrl,
      comfySharedDir: extShared,
      comfyInstallDir: path.join(tempDir, 'nonexistent-comfy'),
    });
    const extRuntime = createHostRuntime(extSettings, {
      runtimeTempDir: path.join(tempDir, 'ext-rt'),
    });
    cleanupCallbacks.push(() => extRuntime.dispose());

    const attached = await extRuntime.processManager.probeExternalAttach(1000);
    expect(attached).toBe(true);
    expect(extRuntime.processManager.isExternalUnmanagedInstance).toBe(true);

    let extWs = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      gateMode: 'auto_run',
      tier: 'safe_720p',
    });
    const addCn = insertBlockAfter(extWs, 'controlnet_guidance', 'prompt_pos_1', {
      params: {
        imagePath: 'cn_edge.png',
        preprocessor: 'canny_native',
      },
    });
    if (addCn.ok) extWs = addCn.ast;
    const addImg = insertBlockAfter(extWs, 'image_load_img2img', 'latent_1', {
      params: {
        imagePath: 'ref_img.png',
        denoise: 0.55,
      },
    });
    if (addImg.ok) extWs = addImg.ast;
    const addDet = insertBlockAfter(extWs, 'detailer_face_refine', 'vae_1', {
      params: { engineMode: 'zero_sampler_enhance' },
    });
    if (addDet.ok) extWs = addDet.ast;

    const sub = extRuntime.queueScheduler.submitWorkspace({
      workspace: extWs,
      userApproved: true,
    });
    expect(sub.accepted).toBe(true);
    if (!sub.accepted) return;

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const job = extRuntime.queueScheduler
        .getJobsSnapshot()
        .find((j) => j.jobId === sub.job.jobId);
      if (job?.status === 'succeeded' || job?.status === 'failed') {
        expect(job.status).toBe('succeeded');
        expect(job.outputImageUrls.length).toBeGreaterThan(0);
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  it('enforces CustomNodeManager whitelist (400), confirmationToken (403), Zip-Slip guard (422), Torch-pin constraint lock, and .disabled toggle', async () => {
    // 1. Unit verify `buildTorchPinConstraintAndFilteredReqs`
    const guarded = buildTorchPinConstraintAndFilteredReqs(
      '# Third-party custom node deps\ntorch>=2.0.0\ntorchvision\ntorchaudio==2.1.0\n--extra-index-url https://evil.example/simple\nnumpy>=1.24.0\neinox>=0.7.0\n',
      '2.12.0+rocm7.14.0',
    );
    expect(guarded.strippedPackages).toContain('torch');
    expect(guarded.strippedPackages).toContain('torchvision');
    expect(guarded.strippedPackages).toContain('torchaudio');
    expect(guarded.filteredRequirementsTxt).toBe('numpy>=1.24.0\neinox>=0.7.0\n');
    expect(guarded.constraintContent).toBe('torch==2.12.0+rocm7.14.0\n');

    // 2. End-to-end CustomNodeManager + CustomNodeSimulator
    const tempDir = await makeTempDir('t012-cnodes-');
    const cnodeLayout = await createMockTrustedComfyLayout(tempDir, {
      codeDir: path.join(tempDir, 'ComfyUI'),
    });
    const customNodesDir = path.join(cnodeLayout.comfyCodeDir, 'custom_nodes');
    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanupCallbacks.push(() => nodeSim.stop());

    const capturedDryRuns: Array<{ args: readonly string[]; constraintTxt: string; filteredTxt: string }> = [];
    const capturedOfflineInstalls: Array<{ args: readonly string[]; lockTxt: string }> = [];
    const manager = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: cnodeLayout.comfyCodeDir,
        customNodesDir,
        pythonExecPath: cnodeLayout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: cnodeLayout.trustContext,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: async ({ args }) => {
        const rIdx = args.indexOf('-r');
        const cIdx = args.indexOf('-c');
        if (args.includes('--dry-run')) {
          const filteredTxt = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
          const constraintTxt = cIdx >= 0 ? await readFile(args[cIdx + 1]!, 'utf8') : '';
          capturedDryRuns.push({ args, constraintTxt, filteredTxt });
          const reportIdx = args.indexOf('--report');
          const pkgLines = filteredTxt
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const installEntries = pkgLines.map((line) => {
            const name = line.split(/[<>=!~;\s]/)[0]!;
            const whl = nodeSim.getMockWheelArtifact(name, '1.0.0');
            return {
              metadata: { name, version: '1.0.0' },
              download_info: {
                url: whl.url,
                archive_info: { hashes: { sha256: whl.sha256 } },
              },
            };
          });
          await writeFile(args[reportIdx + 1]!, JSON.stringify({ install: installEntries }), 'utf8');
          return;
        }
        const lockTxt = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
        capturedOfflineInstalls.push({ args, lockTxt });
      },
    });

    // Non-whitelisted repo ID -> 400
    await expect(
      manager.prepareInstall({ selectedNodes: ['arbitrary_untrusted_repo'] }),
    ).rejects.toMatchObject({ httpStatus: 400 } satisfies Partial<CustomNodeError>);

    // Valid prepare -> missing/wrong token -> 403
    const prepared = await manager.prepareInstall({
      selectedNodes: ['comfyui_controlnet_aux', 'comfyui_gguf'],
      origin: 'ui',
    });
    expect(prepared.ticket?.confirmationToken).toBeTruthy();

    await expect(
      manager.startApprovedInstall({
        ticketId: prepared.ticket!.ticketId,
        confirmationToken: 'forged_token_value',
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ httpStatus: 403 } satisfies Partial<CustomNodeError>);

    // Zip-Slip fault injection -> 422 & zero files written to custom_nodes
    nodeSim.injectZipSlipTraversal(true);
    await expect(
      manager.startApprovedInstall({
        ticketId: prepared.ticket!.ticketId,
        confirmationToken: prepared.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ httpStatus: 422 } satisfies Partial<CustomNodeError>);
    expect(existsSync(path.join(customNodesDir, 'comfyui_controlnet_aux'))).toBe(false);

    // Disarm Zip-Slip, issue fresh single-use ticket, install cleanly & verify Torch lock
    nodeSim.injectZipSlipTraversal(false);
    const prepared2 = await manager.prepareInstall({
      selectedNodes: ['comfyui_controlnet_aux', 'comfyui_gguf'],
      origin: 'ui',
    });
    const completed = await manager.startApprovedInstall({
      ticketId: prepared2.ticket!.ticketId,
      confirmationToken: prepared2.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect(completed.status).toBe('completed');
    expect(capturedDryRuns.length).toBe(2);
    expect(capturedDryRuns[0]!.constraintTxt).toBe('torch==2.11.0+cu128\n');
    expect(capturedDryRuns[0]!.filteredTxt).not.toContain('torch');
    expect(capturedDryRuns[0]!.filteredTxt).toContain('einox');
    expect(capturedOfflineInstalls.length).toBe(2);
    expect(capturedOfflineInstalls[0]!.args).toContain('--no-index');
    expect(capturedOfflineInstalls[0]!.args).toContain('--no-deps');
    expect(capturedOfflineInstalls[0]!.args).toContain('--require-hashes');
    expect(capturedOfflineInstalls[0]!.lockTxt).toContain('einox==1.0.0 --hash=sha256:');

    // Toggle disable (.disabled) and re-enable
    const afterDisable = await manager.toggleNode({
      nodeId: 'comfyui_controlnet_aux',
      enabled: false,
    });
    expect(
      afterDisable.find((n) => n.nodeId === 'comfyui_controlnet_aux')?.state,
    ).toBe('installed_disabled');
    expect(existsSync(path.join(customNodesDir, 'comfyui_controlnet_aux.disabled'))).toBe(true);

    const afterEnable = await manager.toggleNode({
      nodeId: 'comfyui_controlnet_aux',
      enabled: true,
    });
    expect(
      afterEnable.find((n) => n.nodeId === 'comfyui_controlnet_aux')?.state,
    ).toBe('installed_enabled');
  });

  it('supports extensible Twin GPU Profiles (built-in + custom RTX 5090), Agent Tools, and SSR rendering of 4-tab drawer & new blocks', async () => {
    expect(BUILTIN_TWIN_GPU_PROFILES.length).toBe(10);
    expect(BUILTIN_TWIN_GPU_PROFILES.map((p) => p.profileId)).toEqual(
      expect.arrayContaining([
        'mirror_host_gpu',
        'rx9070xt_16g_rocm',
        'rtx5070_8g_blackwell',
        'rtx4060_8g_cuda',
        'igpu_ultrabook',
      ]),
    );
    expect(CURATED_CUSTOM_NODE_PACKS.length).toBe(4);
    expect(CURATED_BASE_MODEL_PACKS.length).toBe(14);

    const custom5090 = buildCustomTwinGpuProfile({
      labelZh: '自定义 RTX 5090 32GB',
      vendor: 'nvidia',
      modelName: 'NVIDIA GeForce RTX 5090',
      vramGb: 32,
      ramGb: 64,
    });
    expect(custom5090.isBlackwellSm120).toBe(true);
    expect(custom5090.builtin).toBe(false);

    const tempDir = await makeTempDir('t012-twin-');
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempDir, 'shared'),
    });
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      gpuDetector: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 4060, 8192, 8.9')!,
      diskScanner: async () => [],
      distroScanner: async () => [],
    });
    cleanupCallbacks.push(() => runtime.dispose());

    // Switch to RTX 5070 Blackwell -> NVFP4 becomes recommended!
    const blackwellRep = await runtime.selectTwinProfile('rtx5070_8g_blackwell');
    expect(blackwellRep.detectedGpu.isBlackwellSm120).toBe(true);
    expect(blackwellRep.gpuLabel).toContain(SANDBOX_DISPLAY_NAME_ZH);

    // Switch to iGPU Ultrabook -> canBootstrapLocal becomes false!
    const igpuRep = await runtime.selectTwinProfile('igpu_ultrabook');
    expect(igpuRep.detectedGpu.canBootstrapLocal).toBe(false);

    // Save custom RTX 5090 32GB profile & delete it
    const savedCustom = await runtime.saveCustomTwinProfile({
      labelZh: '🛠 自定义 RTX 5090 (32GB)',
      vendor: 'nvidia',
      modelName: 'NVIDIA GeForce RTX 5090 (32GB)',
      vramGb: 32,
    });
    expect(savedCustom.report.detectedGpu.modelName).toBe('NVIDIA GeForce RTX 5090 (32GB)');
    expect(formatShortGpuBadgeLabel(savedCustom.report.detectedGpu)).toBe('RTX 5090 (32G CUDA)');
    expect(savedCustom.profiles.some((p) => p.profileId === savedCustom.created.profileId)).toBe(
      true,
    );
    const afterDel = await runtime.deleteCustomTwinProfile(savedCustom.created.profileId);
    expect(afterDel.activeProfileId).toBe('mirror_host_gpu');

    // Agent Tools: comfy_workspace_patch & comfy_env_setup (prepare_custom_nodes strips confirmationToken!)
    const tools = new Map<string, ToolDefinition>();
    const fakeCtx = {
      tools: {
        register(def: ToolDefinition) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      effect(fn: () => void | (() => void)) {
        const c = fn();
        return () => c?.();
      },
    } as unknown as Context;

    let ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    registerComfyAgentTools(fakeCtx, {
      settings,
      comfyClient: runtime.comfyClient,
      processManager: runtime.processManager,
      queueScheduler: runtime.queueScheduler,
      bootstrapProvisioner: runtime.bootstrapProvisioner,
      customNodeManager: runtime.customNodeManager,
      inspectEnvironment: () => runtime.inspectEnvironment(),
      scanLocalDistros: (d) => runtime.scanLocalDistros(d),
      getWorkspace: () => ws,
      setWorkspace: (next) => {
        ws = next;
        return compileWorkspaceAst(ws);
      },
      broadcastSse: () => {},
    });

    const patchTool = tools.get('comfy_workspace_patch')!;
    const patchRes = (await patchTool.execute(
      {
        img2img: { imagePath: 'sketch.png', denoise: 0.6 },
        controlnet: { imagePath: 'pose.png', preprocessor: 'canny_native', strength: 0.8 },
        faceDetailer: { engineMode: 'zero_sampler_enhance', featherPx: 20 },
      },
      { signal: new AbortController().signal } as never,
    )) as { ok: boolean; applied: boolean; changedBlockIds: string[] };
    expect(patchRes.ok).toBe(true);
    expect(patchRes.applied).toBe(true);
    expect(patchRes.changedBlockIds.length).toBe(3);

    const envTool = tools.get('comfy_env_setup')!;
    const prepNodesRes = (await envTool.execute(
      {
        action: 'prepare_custom_nodes',
        selectedCustomNodes: ['comfyui_controlnet_aux'],
      },
      { signal: new AbortController().signal } as never,
    )) as {
      ok: boolean;
      started: boolean;
      autoRunExemptBlocked: boolean;
      pendingCustomNodeJob: { ticket: Record<string, unknown> };
    };
    expect(prepNodesRes.ok).toBe(true);
    expect(prepNodesRes.started).toBe(false);
    expect(prepNodesRes.autoRunExemptBlocked).toBe(true);
    expect(prepNodesRes.pendingCustomNodeJob.ticket.confirmationToken).toBeUndefined();

    // SSR check of Workbench + 4-Tab Environment Drawer (`nodes` & `inspect`)
    const store = new StudioStore({ initialWorkspace: ws });
    store.openEnvDrawer({ tab: 'nodes' });
    const nodesDrawerHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(nodesDrawerHtml).toContain('扩展节点');
    expect(nodesDrawerHtml).toContain('controlnet_aux');

    store.setEnvTab('inspect');
    const inspectDrawerHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(inspectDrawerHtml).toContain(SANDBOX_DISPLAY_NAME_ZH);
    expect(inspectDrawerHtml).toContain('新增自定义仿真显卡');

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).toContain('ControlNet 精准控图');
    expect(wbHtml).toContain('图生图参考底图');
    expect(wbHtml).toContain('面部与焦点安全精修');
  });
});
