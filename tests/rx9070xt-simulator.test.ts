import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ComfyPromptGraph, ComfySystemStatsPayload } from '../src/shared/index.js';
import {
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  parsePngHeader,
  Rx9070XtSimulator,
} from '../src/simulator/index.js';

function createValidKrea2Prompt(seed = 849201442, steps = 12): ComfyPromptGraph {
  return {
    '1': {
      class_type: 'UNETLoader',
      inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors', weight_dtype: 'fp8_e4m3fn' },
    },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'qwen_image' },
    },
    '3': {
      class_type: 'VAELoader',
      inputs: { vae_name: 'qwen_image_vae.safetensors' },
    },
    '4': {
      class_type: 'CLIPTextEncode',
      inputs: { text: '35mm Kodak Vision3 500T film portrait', clip: ['2', 0] },
    },
    '5': {
      class_type: 'ConditioningZeroOut',
      inputs: { conditioning: ['4', 0] },
    },
    '6': {
      class_type: 'EmptyLatentImage',
      inputs: { width: 1536, height: 864, batch_size: 1 },
    },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        seed,
        steps,
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        denoise: 1.0,
      },
    },
    '8': {
      class_type: 'VAEDecodeTiled',
      inputs: {
        samples: ['7', 0],
        vae: ['3', 0],
        tile_size: 512,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    '9': {
      class_type: 'SaveImage',
      inputs: { images: ['8', 0], filename_prefix: 'ComfyScratch_Test' },
    },
  };
}

interface CollectedWsEvents {
  readonly jsonMessages: Array<{ type: string; data: Record<string, unknown> }>;
  readonly binaryFrames: Buffer[];
  readonly ws: WebSocket;
}

async function openSimulatorWs(wsUrl: string, clientId: string): Promise<CollectedWsEvents> {
  const jsonMessages: Array<{ type: string; data: Record<string, unknown> }> = [];
  const binaryFrames: Buffer[] = [];
  const ws = new WebSocket(`${wsUrl}?clientId=${encodeURIComponent(clientId)}`);
  ws.binaryType = 'arraybuffer';

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WS connect error'));
    });
  });

  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      jsonMessages.push(JSON.parse(event.data) as { type: string; data: Record<string, unknown> });
    } else if (event.data instanceof ArrayBuffer) {
      binaryFrames.push(Buffer.from(event.data));
    }
  });

  return { jsonMessages, binaryFrames, ws };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Rx9070XtSimulator high-fidelity ComfyUI v0.42.1 twin', () => {
  let sim: Rx9070XtSimulator | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (sim) {
      await sim.stop();
      sim = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('serves authentic RX 9070 XT /system_stats, /object_info, and imports real env_snapshot.json', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
    const { baseUrl } = await sim.start();

    const statsResp = await fetch(`${baseUrl}/system_stats`);
    expect(statsResp.status).toBe(200);
    const stats = (await statsResp.json()) as ComfySystemStatsPayload;
    expect(stats.system.comfyui_version).toBe('0.42.1');
    expect(stats.system.python_version).toContain('3.13.12');
    expect(stats.system.pytorch_version).toContain('2.12.0+rocm7.14.0');
    expect(stats.system.argv).toContain('--disable-dynamic-vram');
    expect(stats.system.argv).toContain('--disable-smart-memory');
    expect(stats.devices[0]?.name).toBe('AMD Radeon RX 9070 XT (gfx1201)');
    expect(stats.devices[0]?.vram_total).toBe(17_093_969_920);

    // Import a custom env_snapshot.json from disk and verify /object_info updates dynamically
    const dir = await mkdtemp(path.join(os.tmpdir(), 'env-snap-test-'));
    tempDirs.push(dir);
    const snapPath = path.join(dir, 'env_snapshot.json');
    await writeFile(
      snapPath,
      JSON.stringify({
        ...DEFAULT_RX9070XT_ENV_SNAPSHOT,
        loras: ['krea2/custom_imported_lora.safetensors'],
      }),
      'utf8',
    );
    await sim.loadEnvSnapshot(snapPath);

    const objInfoResp = await fetch(`${baseUrl}/object_info/LoraLoader`);
    expect(objInfoResp.status).toBe(200);
    const objInfo = (await objInfoResp.json()) as {
      LoraLoader: { input: { required: { lora_name: [string[]] } } };
    };
    expect(objInfo.LoraLoader.input.required.lora_name[0]).toContain('krea2/custom_imported_lora.safetensors');
  });

  it('streams progressive binary PREVIEW_IMAGE PNGs over WS, writes real PNG for /view, and recovers VRAM on POST /free', async () => {
    const stdoutLines: string[] = [];
    sim = new Rx9070XtSimulator({
      stepIntervalMs: 5,
      onStdoutLine: (line) => stdoutLines.push(line),
    });
    const { baseUrl, wsUrl } = await sim.start();

    const beforeStats = (await (await fetch(`${baseUrl}/system_stats`)).json()) as ComfySystemStatsPayload;
    const coldVramFree = beforeStats.devices[0]!.vram_free;
    const coldPagefileFree = beforeStats.system.pagefile_free!;

    const wsClient = await openSimulatorWs(wsUrl, 'test-client-1');
    try {
      const promptResp = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: createValidKrea2Prompt(849201442, 12), client_id: 'test-client-1' }),
      });
      expect(promptResp.status).toBe(200);
      const { prompt_id: promptId } = (await promptResp.json()) as { prompt_id: string };

      await waitForCondition(() =>
        wsClient.jsonMessages.some((m) => m.type === 'execution_success' && m.data.prompt_id === promptId),
      );

      const progressEvents = wsClient.jsonMessages.filter((m) => m.type === 'progress');
      expect(progressEvents.length).toBe(12);
      expect(progressEvents[11]?.data.value).toBe(12);
      expect(stdoutLines.length).toBe(12);

      // Verify binary PREVIEW_IMAGE frames carry ComfyUI 8-byte header [1 (PREVIEW_IMAGE), 2 (PNG)] + valid PNG bytes
      expect(wsClient.binaryFrames.length).toBe(12);
      const firstPreview = wsClient.binaryFrames[0]!;
      expect(firstPreview.readUInt32BE(0)).toBe(1);
      expect(firstPreview.readUInt32BE(4)).toBe(2);
      const previewHeader = parsePngHeader(firstPreview.subarray(8));
      expect(previewHeader.validSignature).toBe(true);
      expect(previewHeader.width).toBe(96);
      expect(previewHeader.height).toBe(54);

      // Verify history + /view serves a real valid PNG file written to sandbox output dir
      const historyMap = (await (await fetch(`${baseUrl}/history/${promptId}`)).json()) as Record<
        string,
        { outputs: Record<string, { images: Array<{ filename: string }> }> }
      >;
      const savedFilename = historyMap[promptId]?.outputs['9']?.images[0]?.filename;
      expect(savedFilename).toBeTruthy();

      const viewResp = await fetch(
        `${baseUrl}/view?filename=${encodeURIComponent(savedFilename!)}&type=output&subfolder=`,
      );
      expect(viewResp.status).toBe(200);
      expect(viewResp.headers.get('content-type')).toContain('image/png');
      const pngBytes = Buffer.from(await viewResp.arrayBuffer());
      const finalHeader = parsePngHeader(pngBytes);
      expect(finalHeader.validSignature).toBe(true);
      expect(finalHeader.width).toBe(128);
      expect(finalHeader.height).toBe(72);

      // Verify Krea 2 loaded VRAM/pagefile watermark drop and POST /free Auto-Purge recovery
      const loadedStats = (await (await fetch(`${baseUrl}/system_stats`)).json()) as ComfySystemStatsPayload;
      expect(loadedStats.devices[0]!.vram_free).toBeLessThan(coldVramFree - 10_000_000_000);
      expect(loadedStats.system.pagefile_free!).toBeLessThan(coldPagefileFree);

      const freeResp = await fetch(`${baseUrl}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      });
      expect(freeResp.status).toBe(200);

      const purgedStats = (await (await fetch(`${baseUrl}/system_stats`)).json()) as ComfySystemStatsPayload;
      expect(purgedStats.devices[0]!.vram_free).toBe(coldVramFree);
      expect(purgedStats.system.pagefile_free).toBe(coldPagefileFree);
      expect(sim.getTelemetrySnapshot().freeCallCount).toBe(1);
    } finally {
      wsClient.ws.close();
    }
  });

  it('freezes silently after injected step, ignores POST /interrupt, and recovers cleanly via killAndRestart()', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
    const { baseUrl, wsUrl } = await sim.start();
    sim.injectSilentDeadlock({ afterStep: 6 });

    const wsClient = await openSimulatorWs(wsUrl, 'deadlock-client');
    try {
      await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: createValidKrea2Prompt(111222333, 12), client_id: 'deadlock-client' }),
      });

      await waitForCondition(() => sim!.getTelemetrySnapshot().deadlocked === true);
      await waitForCondition(
        () => wsClient.jsonMessages.filter((m) => m.type === 'progress').length === 6,
      );

      const progressBeforeInterrupt = wsClient.jsonMessages.filter((m) => m.type === 'progress').length;
      expect(progressBeforeInterrupt).toBe(6);

      // POST /interrupt returns 200 OK yet fails to clear silent ROCm HIP deadlock
      const intResp = await fetch(`${baseUrl}/interrupt`, { method: 'POST' });
      expect(intResp.status).toBe(200);
      await new Promise((r) => setTimeout(r, 40));

      expect(sim.getTelemetrySnapshot().deadlocked).toBe(true);
      expect(sim.getTelemetrySnapshot().interruptCallCount).toBe(1);
      expect(wsClient.jsonMessages.filter((m) => m.type === 'progress').length).toBe(6);

      // Watchdog hard kill & restart recovers fresh ready state
      await sim.killAndRestart({ preservePort: true });
      const recovered = sim.getTelemetrySnapshot();
      expect(recovered.deadlocked).toBe(false);
      expect(recovered.modelsLoaded).toBeNull();
      expect(recovered.restartCount).toBe(1);
    } finally {
      wsClient.ws.close();
    }
  });

  it('triggers HIP silent deadlock on unsafe VAEDecodeTiled 256/48 or bare VAEDecode, and emits execution_error on HIP OOM', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 3 });
    const { baseUrl, wsUrl } = await sim.start();
    sim.injectHipTileCrash(true);

    const rogue256 = createValidKrea2Prompt(9001, 2);
    rogue256['8'] = {
      class_type: 'VAEDecodeTiled',
      inputs: { samples: ['7', 0], vae: ['3', 0], tile_size: 256, overlap: 48 },
    };

    await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: rogue256 }),
    });
    await waitForCondition(() => sim!.getTelemetrySnapshot().deadlocked === true);
    expect(sim.getTelemetrySnapshot().deadlockNodeId).toBe('8');
    expect(sim.getTelemetrySnapshot().deadlockReason).toContain('256');

    // Restart and verify bare VAEDecode also deadlocks
    await sim.killAndRestart({ preservePort: true });
    const bareVaePrompt = createValidKrea2Prompt(9002, 2);
    bareVaePrompt['8'] = {
      class_type: 'VAEDecode',
      inputs: { samples: ['7', 0], vae: ['3', 0] },
    };
    await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: bareVaePrompt }),
    });
    await waitForCondition(() => sim!.getTelemetrySnapshot().deadlocked === true);
    expect(sim.getTelemetrySnapshot().deadlockNodeId).toBe('8');

    // Restart and verify explicit HIP runtime error fault injection
    await sim.killAndRestart({ preservePort: true });
    sim.injectHipRuntimeError({ atStep: 2, message: 'HIP error: out of memory' });
    const wsClient = await openSimulatorWs(wsUrl, 'hip-err-client');
    try {
      const resp = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: createValidKrea2Prompt(9003, 4), client_id: 'hip-err-client' }),
      });
      const { prompt_id: promptId } = (await resp.json()) as { prompt_id: string };
      await waitForCondition(() =>
        wsClient.jsonMessages.some((m) => m.type === 'execution_error' && m.data.prompt_id === promptId),
      );
      const historyMap = (await (await fetch(`${baseUrl}/history/${promptId}`)).json()) as Record<
        string,
        { status: { status_str: string } }
      >;
      expect(historyMap[promptId]?.status.status_str).toBe('error');
    } finally {
      wsClient.ws.close();
    }
  });
});
