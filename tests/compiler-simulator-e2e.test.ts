import { afterEach, describe, expect, it } from 'vitest';
import {
  applyHardwareTierToWorkspace,
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
  validateComfyPromptGuardrails,
} from '../src/compiler/index.js';
import type { ComfySystemStatsPayload, ScratchWorkspaceAst } from '../src/shared/index.js';
import { parsePngHeader, Rx9070XtSimulator } from '../src/simulator/index.js';

interface WsCapture {
  readonly jsonMessages: Array<{ type: string; data: Record<string, unknown> }>;
  readonly binaryFrames: Buffer[];
  readonly ws: WebSocket;
}

async function connectSimulatorWs(wsUrl: string, clientId: string): Promise<WsCapture> {
  const jsonMessages: Array<{ type: string; data: Record<string, unknown> }> = [];
  const binaryFrames: Buffer[] = [];
  const ws = new WebSocket(`${wsUrl}?clientId=${encodeURIComponent(clientId)}`);
  ws.binaryType = 'arraybuffer';

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Simulator WS connect timeout')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Simulator WS connect error'));
    });
  });

  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      jsonMessages.push(JSON.parse(ev.data) as { type: string; data: Record<string, unknown> });
    } else if (ev.data instanceof ArrayBuffer) {
      binaryFrames.push(Buffer.from(ev.data));
    }
  });

  return { jsonMessages, binaryFrames, ws };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

describe('Compiler -> Rx9070XtSimulator end-to-end execution verification', () => {
  let sim: Rx9070XtSimulator | null = null;

  afterEach(async () => {
    if (sim) {
      await sim.stop();
      sim = null;
    }
  });

  it('compiles Krea 2 Turbo + LoRA workspace, validates against /object_info, streams 12 WS preview frames, outputs real PNG, and purges VRAM via /free', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 4 });
    const { baseUrl, wsUrl } = await sim.start();

    const baseAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'balanced_864p',
      seed: 849201442,
      subjectPrompt: 'portrait of an architect in warm golden hour window light',
    });
    const astWithLora: ScratchWorkspaceAst = {
      ...baseAst,
      blocks: {
        ...baseAst.blocks,
        lora_1: {
          ...baseAst.blocks.lora_1!,
          params: {
            loraName: 'krea2/cinema_kodak_500t_v1.safetensors',
            strengthModel: 0.75,
            strengthClip: 0.75,
            triggerWords: ['kodak 500t film'],
            autoInjectTriggers: true,
          },
        },
      },
    };

    const compiled = compileWorkspaceAst(astWithLora);
    expect(compiled.ok).toBe(true);
    expect(compiled.arch).toBe('krea2');
    expect(compiled.comfyPrompt).toBeDefined();
    expect(validateComfyPromptGuardrails(compiled.comfyPrompt!, { arch: 'krea2' })).toEqual([]);

    // Verify every compiled node class_type exists in simulator /object_info
    const objectInfoResp = await fetch(`${baseUrl}/object_info`);
    expect(objectInfoResp.status).toBe(200);
    const objectInfo = (await objectInfoResp.json()) as Record<string, unknown>;
    for (const node of Object.values(compiled.comfyPrompt!)) {
      expect(objectInfo[node.class_type]).toBeDefined();
    }

    const wsCapture = await connectSimulatorWs(wsUrl, 'e2e-krea2-client');
    try {
      const submitResp = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: compiled.comfyPrompt,
          client_id: 'e2e-krea2-client',
        }),
      });
      expect(submitResp.status).toBe(200);
      const { prompt_id: promptId } = (await submitResp.json()) as { prompt_id: string };

      await waitFor(() =>
        wsCapture.jsonMessages.some(
          (m) => m.type === 'execution_success' && m.data.prompt_id === promptId,
        ),
      );

      expect(sim.getTelemetrySnapshot().deadlocked).toBe(false);
      expect(wsCapture.binaryFrames.length).toBe(12);
      const firstPreview = wsCapture.binaryFrames[0]!;
      expect(firstPreview.readUInt32BE(0)).toBe(1);
      expect(firstPreview.readUInt32BE(4)).toBe(2);
      const firstPreviewHeader = parsePngHeader(firstPreview.subarray(8));
      expect(firstPreviewHeader).toMatchObject({
        validSignature: true,
        width: 96,
        height: 54,
        bitDepth: 8,
        colorType: 2,
      });

      const historyResp = await fetch(`${baseUrl}/history/${promptId}`);
      expect(historyResp.status).toBe(200);
      const historyJson = (await historyResp.json()) as Record<
        string,
        {
          status: { status_str: string; completed: boolean };
          outputs: Record<string, { images: Array<{ filename: string }> }>;
        }
      >;
      const entry = historyJson[promptId]!;
      expect(entry.status.completed).toBe(true);
      expect(entry.status.status_str).toBe('success');

      const savedImages = Object.values(entry.outputs).flatMap((o) => o.images);
      expect(savedImages).toHaveLength(1);

      const viewResp = await fetch(
        `${baseUrl}/view?filename=${encodeURIComponent(savedImages[0]!.filename)}&type=output`,
      );
      expect(viewResp.status).toBe(200);
      expect(viewResp.headers.get('content-type')).toBe('image/png');
      const pngBytes = Buffer.from(await viewResp.arrayBuffer());
      expect(parsePngHeader(pngBytes)).toMatchObject({
        validSignature: true,
        width: 128,
        height: 72,
        bitDepth: 8,
        colorType: 2,
      });

      // Verify VRAM pressure before and after Auto-Purge POST /free
      const loadedStats = (await (await fetch(`${baseUrl}/system_stats`)).json()) as ComfySystemStatsPayload;
      const vramWhileLoaded = loadedStats.devices[0]!.vram_free;

      const freeResp = await fetch(`${baseUrl}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      });
      expect(freeResp.status).toBe(200);

      const purgedStats = (await (await fetch(`${baseUrl}/system_stats`)).json()) as ComfySystemStatsPayload;
      expect(purgedStats.devices[0]!.vram_free).toBeGreaterThan(vramWhileLoaded);
    } finally {
      wsCapture.ws.close();
    }
  });

  it('compiles Illustrious SDXL safe_720p + macro expansion + UpscaleModelLoader and runs 24 steps cleanly to PNG output', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 3 });
    const { baseUrl, wsUrl } = await sim.start();

    const macroIllustriousAst: ScratchWorkspaceAst = {
      schemaVersion: 1,
      workspaceId: 'ws_e2e_illustrious',
      title: 'Illustrious Safe E2E',
      gateMode: 'auto_run',
      rootHatId: 'hat_1',
      blocks: {
        hat_1: {
          id: 'hat_1',
          kind: 'hat_workflow_entry',
          category: 'preset_hat',
          arch: 'illustrious',
          params: {
            tier: 'balanced_864p',
            gateMode: 'auto_run',
            seed: 527190331,
          },
          inputs: {},
          nextId: 'macro_anime',
        },
        macro_anime: {
          id: 'macro_anime',
          kind: 'macro_quick_preset',
          category: 'preset_hat',
          arch: 'illustrious',
          params: {
            presetId: 'delicate_brush_anime_wallpaper',
            subjectPrompt: '1girl, starry night observatory, telescope, celestial glow',
          },
          inputs: {},
        },
      },
      detachedRootIds: [],
      updatedAt: '2026-12-03T00:00:00.000Z',
    };

    const safeAst = applyHardwareTierToWorkspace(macroIllustriousAst, 'safe_720p');
    const compiled = compileWorkspaceAst(safeAst);
    expect(compiled.ok).toBe(true);
    expect(compiled.arch).toBe('illustrious');
    expect(compiled.tier).toBe('safe_720p');
    expect(compiled.comfyPrompt).toBeDefined();

    const objectInfo = (await (await fetch(`${baseUrl}/object_info`)).json()) as Record<string, unknown>;
    for (const node of Object.values(compiled.comfyPrompt!)) {
      expect(objectInfo[node.class_type]).toBeDefined();
    }

    const wsCapture = await connectSimulatorWs(wsUrl, 'e2e-illustrious-client');
    try {
      const submitResp = await fetch(`${baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: compiled.comfyPrompt,
          client_id: 'e2e-illustrious-client',
        }),
      });
      expect(submitResp.status).toBe(200);
      const { prompt_id: promptId } = (await submitResp.json()) as { prompt_id: string };

      await waitFor(() =>
        wsCapture.jsonMessages.some(
          (m) => m.type === 'execution_success' && m.data.prompt_id === promptId,
        ),
      );

      expect(sim.getTelemetrySnapshot().deadlocked).toBe(false);
      expect(wsCapture.binaryFrames.length).toBe(24);

      const historyJson = (await (await fetch(`${baseUrl}/history/${promptId}`)).json()) as Record<
        string,
        { outputs: Record<string, { images: Array<{ filename: string }> }> }
      >;
      const outputImg = Object.values(historyJson[promptId]!.outputs).flatMap((o) => o.images)[0]!;
      expect(outputImg.filename).toContain('ComfyScratch_Illustrious_Wallpaper');

      const viewResp = await fetch(
        `${baseUrl}/view?filename=${encodeURIComponent(outputImg.filename)}&type=output`,
      );
      expect(viewResp.status).toBe(200);
      const pngBytes = Buffer.from(await viewResp.arrayBuffer());
      expect(parsePngHeader(pngBytes)).toMatchObject({
        validSignature: true,
        width: 128,
        height: 72,
        bitDepth: 8,
        colorType: 2,
      });
    } finally {
      wsCapture.ws.close();
    }
  });
});
