import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  adaptComfyPromptForRealBackend,
  ComfyClient,
  createHostRuntime,
  createHostSettingsReader,
  formatExtraModelPathsYaml,
  NVIDIA_CUDA_VERIFIED_FLAGS,
  parseStdoutStepHeartbeat,
  prepareComfyLaunchSpec,
  ProcessManager,
  RX9070XT_VERIFIED_ROCM_FLAGS,
  scanSharedModelsDir,
  SilentDeadlockWatchdog,
  type ComfyLaunchSpec,
  type ManagedChildProcessHandle,
  type ProcessPriorityLevel,
} from '../src/host/index.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import { buildPresetWorkspaceAst } from '../src/shared/index.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';

class FakeChildProcess extends EventEmitter implements ManagedChildProcessHandle {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    this.emit('exit', null, typeof signal === 'string' ? signal : 'SIGKILL');
    return true;
  }
}

describe('Host ProcessManager, ComfyClient shared model scanner & 10-min Watchdog unit contracts', () => {
  const tempDirs: string[] = [];
  let mockServer: Server | null = null;

  afterEach(async () => {
    if (mockServer) {
      const s = mockServer;
      mockServer = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  it('scans ComfyUI-Shared/models/* for .safetensors without touching missing install dirs', async () => {
    const missingCatalog = await scanSharedModelsDir(
      path.join(os.tmpdir(), 'nonexistent-comfy-shared-dir-xyz'),
    );
    expect(missingCatalog.directoryExists).toBe(false);
    expect(missingCatalog.loras).toEqual([]);

    const sharedRoot = await mkdtemp(path.join(os.tmpdir(), 'cs-shared-scan-'));
    tempDirs.push(sharedRoot);

    await mkdir(path.join(sharedRoot, 'models', 'unet'), { recursive: true });
    await mkdir(path.join(sharedRoot, 'models', 'loras', 'krea2'), { recursive: true });
    await mkdir(path.join(sharedRoot, 'models', 'checkpoints'), { recursive: true });

    await writeFile(
      path.join(sharedRoot, 'models', 'unet', 'krea2_turbo_fp8_scaled.safetensors'),
      'stub',
    );
    await writeFile(
      path.join(sharedRoot, 'models', 'loras', 'krea2', 'cinema_500t.safetensors'),
      'stub',
    );
    // Unsafe pickle/ckpt files must be ignored by scanner
    await writeFile(path.join(sharedRoot, 'models', 'loras', 'krea2', 'legacy_unsafe.ckpt'), 'bad');
    await writeFile(
      path.join(sharedRoot, 'models', 'checkpoints', 'illustrious_xl_v11.safetensors'),
      'stub',
    );

    const catalog = await scanSharedModelsDir(sharedRoot);
    expect(catalog.directoryExists).toBe(true);
    expect(catalog.unetModels).toEqual(['krea2_turbo_fp8_scaled.safetensors']);
    expect(catalog.loras).toEqual(['krea2/cinema_500t.safetensors']);
    expect(catalog.checkpoints).toEqual(['illustrious_xl_v11.safetensors']);
  });

  it('spawns real-mode ComfyUI on demand with ROCm flags, isolated extra_model_paths.yaml, BelowNormal priority, and 8s hard-kill restart', async () => {
    let statsReady = false;
    mockServer = createServer((req, res) => {
      if (req.url === '/system_stats') {
        if (!statsReady) {
          res.statusCode = 503;
          res.end('starting');
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            system: { os: 'nt', comfyui_version: '0.42.1' },
            devices: [{ name: 'AMD Radeon RX 9070 XT (gfx1201)', vram_total: 17093969920 }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => mockServer!.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cs-pm-unit-'));
    tempDirs.push(tempRoot);
    const installDir = path.join(tempRoot, 'ComfyUI-Install');
    const sharedDir = path.join(tempRoot, 'ComfyUI-Shared');
    const runtimeTempDir = path.join(tempRoot, 'runtime-temp');
    const layout = await createMockTrustedComfyLayout(tempRoot, {
      codeDir: installDir,
      sharedDir,
    });

    const spawnedSpecs: ComfyLaunchSpec[] = [];
    const spawnedChildren: FakeChildProcess[] = [];
    const killedPids: number[] = [];
    const priorityCalls: Array<{ pid: number; level: ProcessPriorityLevel }> = [];
    let nextPid = 4100;

    let belowNormal = true;
    const settings = createHostSettingsReader({
      comfyBaseUrl: baseUrl,
      comfyInstallDir: installDir,
      comfySharedDir: sharedDir,
      simulatorMode: 'disabled',
      belowNormalPriority: { get: () => belowNormal },
    });

    const client = new ComfyClient({ getBaseUrl: () => baseUrl });
    const stepLines: string[] = [];

    const pm = new ProcessManager({
      settings,
      probeReady: (t) => client.probeReady(t),
      runtimeTempDir,
      trustContext: layout.trustContext,
      resolvePythonExecutable: () => layout.pythonExecPath,
      spawner: (spec) => {
        spawnedSpecs.push(spec);
        const proc = new FakeChildProcess(nextPid++);
        spawnedChildren.push(proc);
        // Become ready 25ms after spawn
        setTimeout(() => {
          statsReady = true;
        }, 25);
        return proc;
      },
      processTreeKiller: async (pid) => {
        killedPids.push(pid);
        statsReady = false;
        const found = spawnedChildren.find((c) => c.pid === pid);
        found?.emit('exit', 1, null);
      },
      prioritySetter: (pid, level) => {
        priorityCalls.push({ pid, level });
        return true;
      },
      pollIntervalMs: 10,
      restartReadyTimeoutMs: 8_000,
      onStepOutput: (ev) => {
        stepLines.push(ev.line);
      },
    });

    // 1. Strictly cold_stopped before ensureReady()
    expect(pm.state).toBe('cold_stopped');
    expect(spawnedSpecs).toHaveLength(0);

    // 2. On-demand cold start
    const readyUrl = await pm.ensureReady();
    expect(readyUrl).toBe(baseUrl);
    expect(pm.state).toBe('ready_idle');
    expect(pm.belowNormalApplied).toBe(true);
    expect(spawnedSpecs).toHaveLength(1);
    expect(priorityCalls).toEqual([{ pid: 4100, level: 'below_normal' }]);

    const firstSpec = spawnedSpecs[0]!;
    expect(firstSpec.cwd).toBe(installDir);
    for (const rocmFlag of RX9070XT_VERIFIED_ROCM_FLAGS) {
      expect(firstSpec.args).toContain(rocmFlag);
    }
    expect(firstSpec.args).toContain('--extra-model-paths-config');
    expect(firstSpec.outputDir).toBe(path.join(sharedDir, 'output'));
    expect(firstSpec.userInputDir).toBe(path.join(sharedDir, 'input'));
    expect(firstSpec.inputDir).toBe(path.join(runtimeTempDir, 'frozen_inputs'));
    expect(firstSpec.inputDir.startsWith(sharedDir)).toBe(false);
    expect(firstSpec.extraModelPathsFile.startsWith(runtimeTempDir)).toBe(true);

    const yamlContent = await readFile(firstSpec.extraModelPathsFile, 'utf8');
    expect(yamlContent).toBe(formatExtraModelPathsYaml(sharedDir));
    expect(yamlContent).toContain('models/loras');

    // 3. Stdout tqdm line feeds step output listeners
    spawnedChildren[0]!.stdout.write(' 50%|██████████| 6/12 [00:11<00:11, 1.89s/it]\r\n');
    await new Promise((r) => setTimeout(r, 15));
    expect(stepLines).toHaveLength(1);
    expect(parseStdoutStepHeartbeat(stepLines[0]!)).toEqual({
      matched: true,
      step: 6,
      totalSteps: 12,
      secPerIter: 1.89,
    });

    // 4. Live priority toggle to normal
    belowNormal = false;
    await pm.syncPriorityPolicy();
    expect(pm.belowNormalApplied).toBe(false);
    expect(priorityCalls.at(-1)).toEqual({ pid: 4100, level: 'normal' });

    // 5. Watchdog 8-second forceKillAndRestart kills PID 4100 tree & spawns fresh PID 4101
    belowNormal = true;
    pm.markDeadlocked();
    const restartRes = await pm.forceKillAndRestart();
    expect(killedPids).toEqual([4100]);
    expect(spawnedSpecs).toHaveLength(2);
    expect(pm.pid).toBe(4101);
    expect(pm.state).toBe('ready_idle');
    expect(pm.restartCount).toBe(1);
    expect(restartRes.recoveredInMs).toBeLessThan(8_000);

    await pm.stop();
    expect(pm.state).toBe('cold_stopped');
    expect(killedPids).toEqual([4100, 4101]);
  });

  it('enforces exact 10-minute (600_000ms) default Watchdog threshold with virtual clock and blocks cold start on review_first / guardrails', async () => {
    let fakeClockMs = 1_000_000;
    let restartInvocations = 0;
    const detectedEvents: Array<{ jobId: string; silentDurationMs: number }> = [];

    const watchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000, // Default 10 minutes
      now: () => fakeClockMs,
      randomSeedGenerator: () => 77665544,
      forceKillAndRestart: async () => {
        restartInvocations += 1;
        fakeClockMs += 7_800; // Simulated 7.8s recovery (< 8s target)
        return {
          baseUrl: 'http://127.0.0.1:8188',
          recoveredInMs: 7_800,
          generation: restartInvocations,
        };
      },
      onDeadlockDetected: (info) => {
        detectedEvents.push({ jobId: info.jobId, silentDurationMs: info.silentDurationMs });
      },
    });

    watchdog.startMonitoring({
      jobId: 'job_10min_test',
      workspaceId: 'ws_krea2',
      arch: 'krea2',
      tier: 'high_1080p',
      seed: 12345678,
    });
    // Disarm real interval timer so we drive deterministically via checkNow()
    fakeClockMs += 300_000; // +5 min: stdout step arrives -> refreshes activity!
    expect(
      watchdog.recordProcessOutputLine(' 25%|███| 3/12 [00:05<00:15, 1.91s/it]'),
    ).not.toBeNull();
    expect(await watchdog.checkNow()).toBeNull();

    // +599,999 ms since last heartbeat -> still within 10-minute window
    fakeClockMs += 599_999;
    expect(await watchdog.checkNow()).toBeNull();
    expect(restartInvocations).toBe(0);

    // +2 ms more (600,001 ms > 600,000 ms) -> triggers 10-minute silent deadlock recovery!
    fakeClockMs += 2;
    watchdog.recordHeartbeat({ source: 'ws_executing', nodeId: '8' });
    // Advance another 600,005 ms frozen inside node #8 (VAEDecodeTiled)
    fakeClockMs += 600_005;

    const offer = await watchdog.checkNow();
    expect(restartInvocations).toBe(1);
    expect(detectedEvents).toHaveLength(1);
    expect(offer).toMatchObject({
      jobId: 'job_10min_test',
      forbiddenSeed: 12345678,
      suggestedSeed: 77665544,
      previousTier: 'high_1080p',
      downgradedTier: 'balanced_864p',
      recoveredInMs: 7_800,
    });
    expect(offer?.reasonZh).toContain('#8');
    expect(watchdog.isSeedForbidden('ws_krea2', 12345678)).toBe(true);
    watchdog.dispose();

    // Also verify QueueScheduler never cold-starts ProcessManager when review_first or BLOCK guardrail hits
    const settings = createHostSettingsReader({
      defaultGateMode: 'review_first',
      simulatorMode: 'rx9070xt_twin',
    });
    const runtime = createHostRuntime(settings);
    try {
      const reviewAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
      });
      const gateResult = runtime.queueScheduler.submitWorkspace({
        workspace: reviewAst,
        userApproved: false,
      });
      expect(gateResult.accepted).toBe(false);
      expect(gateResult.status).toBe('awaiting_user_approval');
      expect(runtime.processManager.state).toBe('cold_stopped');

      // Manual /free on cold_stopped backend skips without starting ComfyUI
      const coldPurge = await runtime.queueScheduler.purgeNow('manual');
      expect(coldPurge.skippedColdBackend).toBe(true);
      expect(runtime.processManager.state).toBe('cold_stopped');
    } finally {
      await runtime.dispose();
    }
  });

  it('supports NVIDIA CUDA 8G launch profile (--preview-method auto) and Krea 2 NVFP4 real-ComfyUI graph adaptation', async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), 'comfy-cuda-spec-'));
    try {
      const sharedDir = path.join(sandbox, 'ComfyUI-Shared');
      const layout = await createMockTrustedComfyLayout(sandbox, {
        codeDir: path.join(sandbox, 'ComfyUI'),
        sharedDir,
      });
      await mkdir(path.join(sharedDir, 'models', 'unet'), { recursive: true });
      await writeFile(
        path.join(sharedDir, 'models', 'unet', 'krea2_turbo_nvfp4.safetensors'),
        'nvfp4',
      );

      const cudaSpec = await prepareComfyLaunchSpec({
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: sharedDir,
        runtimeTempDir: path.join(sandbox, 'rt'),
        hardwareProfile: 'cuda_nvidia',
        pythonExecPath: layout.pythonExecPath,
        trustContext: layout.trustContext,
      });
      expect(cudaSpec.pythonCommand).toBe(layout.pythonExecPath);
      expect(cudaSpec.args).toEqual(expect.arrayContaining([...NVIDIA_CUDA_VERIFIED_FLAGS]));
      expect(cudaSpec.args).not.toContain('--disable-dynamic-vram');
      expect(cudaSpec.args).not.toContain('--disable-smart-memory');

      const kreaAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
      const compiled = compileWorkspaceAst(kreaAst);
      expect(compiled.ok).toBe(true);
      const adapted = adaptComfyPromptForRealBackend(compiled.comfyPrompt!, sharedDir);

      const unetNode = Object.values(adapted).find((n) => n.class_type === 'UNETLoader')!;
      const clipNode = Object.values(adapted).find((n) => n.class_type === 'CLIPLoader')!;
      expect(unetNode.inputs.unet_name).toBe('krea2_turbo_nvfp4.safetensors');
      expect(unetNode.inputs.weight_dtype).toBe('default');
      expect(clipNode.inputs.type).toBe('krea2');
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
