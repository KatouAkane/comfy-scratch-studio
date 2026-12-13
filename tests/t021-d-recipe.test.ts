import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_OPEN_TOOL_NAME,
  createAgyMcpAppServer,
  type AgyMcpAppServerInstance,
  type AgyOpenToolStructuredPayload,
} from '../src/adapters/agy/index.js';
import { inspectAndSanitizeWildWorkflow } from '../src/compiler/index.js';
import type { ScratchWorkspaceAst } from '../src/shared/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

describe('T021-D open_comfy_scratch', () => {
  let root: string;
  let app: AgyMcpAppServerInstance;
  let client: Client;
  const inspect = vi.fn(inspectAndSanitizeWildWorkflow);

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021-d-recipe-'));
    inspect.mockReset();
    app = await createAgyMcpAppServer({
      dataDir: path.join(root, 'data'),
      fallbackSharedDir: path.join(root, 'shared'),
      appHtmlPath: path.join(root, 'app.html'),
      initialSettings: { defaultGateMode: 'auto_run', hfToken: 'hf-private-test' },
      runtimeDeps: { runtimeTempDir: path.join(root, 'runtime'), inspectWorkflow: inspect },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await app.mcpServer.connect(serverTransport);
    client = new Client({ name: 't021-d-recipe', version: '1' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function openStudio(args: Record<string, string>) {
    const response = await client.callTool({ name: AGY_OPEN_TOOL_NAME, arguments: args });
    expect(response.isError).not.toBe(true);
    const payload = response.structuredContent as unknown as AgyOpenToolStructuredPayload;
    const text = JSON.stringify(response.content);
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(8192);
    expect(text).not.toContain(app.localServer.authToken);
    return { payload, text };
  }

  async function writeWildPng() {
    const prompt = {
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors' } },
      2: { class_type: 'LoraLoader', inputs: { lora_name: 'unsafe.ckpt', model: ['1', 0] } },
      3: { class_type: 'KSampler', inputs: { model: ['2', 0], seed: 7, steps: 12, cfg: 3.5 } },
      4: { class_type: 'KSampler', inputs: { latent_image: ['3', 0], steps: 8, cfg: 3.5 } },
      5: { class_type: 'VAEDecode', inputs: { samples: ['4', 0] } },
      6: { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
    };
    const recipePath = path.join(root, 'wild.png');
    await writeFile(recipePath, encodeDeterministicPng({
      width: 24, height: 24, step: 4, totalSteps: 4, seed: 7, arch: 'krea2',
      ztxtChunks: { prompt: JSON.stringify(prompt) },
    }));
    return recipePath;
  }

  it('inspects the original PNG once, preserves all findings in SSE and locks the canvas to review', async () => {
    const recipePath = await writeWildPng();
    const server = app.localServer;
    expect((await openStudio({})).payload.workspaceSummary.gateMode).toBe('auto_run');
    const stream = await fetch(server.apiBaseUrl + '/api/events?token=' + server.authToken, {
      signal: AbortSignal.timeout(5000),
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      const { payload, text } = await openStudio({ recipePath, presetId: 'does-not-exist' });
      expect(payload.loadedPreset).toBeUndefined();
      expect(payload.loadedRecipe).toMatchObject({
        ok: true, appliedToCanvas: true, redlineInterceptCount: 3, securityInterceptCount: 1,
      });
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(inspect.mock.calls[0]?.[0].kind).toBe('bytes');
      expect(payload.workspaceSummary.gateMode).toBe('review_first');
      for (const summary of [payload.loadedRecipe!.summaryZh, text]) {
        expect(summary).toContain('红线拦截 3 项');
        expect(summary).toContain('安全拦截 1 项');
        expect(summary).toContain('VAEDecodeTiled');
        expect(summary).toContain('单遍采样');
        expect(summary).toContain('CFG = 1.0');
        expect(summary).not.toContain('零崩溃红线');
      }

      const decoder = new TextDecoder();
      let frames = '';
      while (!/event: workspace_updated\ndata: .+\n\n/.test(frames)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        frames += decoder.decode(chunk.value, { stream: true });
      }
      const events = frames.split('\n').filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      const inspections = events.filter((entry) => entry.type === 'workflow_inspected');
      expect(inspections).toHaveLength(1);
      expect(inspections[0].payload).toMatchObject({
        appliedToCanvas: true,
        report: { sourceFormat: 'png_embedded', redlineInterceptCount: 3, securityInterceptCount: 1 },
      });
      expect(inspections[0].payload.report.findings).toEqual(inspect.mock.results[0]?.value.findings);
      const updated = events.find((entry) => entry.type === 'workspace_updated');
      expect(updated.seq).toBeGreaterThan(inspections[0].seq);
      const workspace = updated.payload.workspace as ScratchWorkspaceAst;
      expect(workspace.gateMode).toBe('review_first');
      expect(workspace.blocks[workspace.rootHatId]?.params.gateMode).toBe('review_first');
      const blocks = Object.values(workspace.blocks);
      expect(blocks.find((b) => b.kind === 'vae_unified_codec')?.params).toMatchObject({
        tileSize: 512, overlap: 64, locked512x64: true,
      });
      const samplers = blocks.filter((b) => b.kind.startsWith('sampler_'));
      expect(samplers).toHaveLength(1);
      expect(samplers[0]?.params.cfg).toBe(1);
      expect(server.mounted.getHealthSnapshot().queueDepth).toBe(0);
    } finally {
      await reader.cancel();
    }
  });

  it('blocks a failed original verification without retrying a cleaned workspace', async () => {
    const recipePath = await writeWildPng();
    const before = (await openStudio({})).payload.workspaceSummary;
    inspect.mockImplementationOnce((input, options) => ({
      ...inspectAndSanitizeWildWorkflow(input, options),
      compileVerifiedOk: false,
    }));
    const { payload, text } = await openStudio({ recipePath });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(payload.loadedRecipe).toMatchObject({
      ok: false, appliedToCanvas: false, redlineInterceptCount: 3, securityInterceptCount: 1,
    });
    expect(text).toContain('BLOCK');
    expect(payload.workspaceSummary).toEqual(before);
  });

  it('rejects UNC and Windows devices before local filesystem resolution', async () => {
    for (const recipePath of [
      '\\\\server\\share\\x.json', '//server/share/x.png', '\\\\.\\NUL.json', '\\\\?\\C:\\x.png',
      'CON.json', 'PrN.png', 'aux.json', 'nul', 'C:\\work\\NuL.json', 'C:COM1.png',
      'sub/com9.png', 'lPt1.json', 'LPT9.png', 'AUX .json',
    ]) {
      const { payload, text } = await openStudio({ recipePath });
      expect(payload.loadedRecipe).toMatchObject({ ok: false, appliedToCanvas: false });
      expect(text).toContain('UNC 路径或 Windows 设备');
    }
    expect(inspect).not.toHaveBeenCalled();
  });

  it('reports unknown presets to both consumers without reflecting secrets or oversized input', async () => {
    const presetId = 'missing-https://user:private-pass@example.com/hf-private-test/' +
      app.localServer.authToken + 'x'.repeat(9000);
    const { payload, text } = await openStudio({ presetId });
    expect(payload.loadedRecipe).toBeUndefined();
    expect(payload.loadedPreset?.ok).toBe(false);
    for (const message of [payload.loadedPreset!.summaryZh, text]) {
      expect(message).toContain('未找到模板');
      expect(message).not.toContain(app.localServer.authToken);
      expect(message).not.toMatch(/private-pass|hf-private-test/);
    }
    const direct = await client.callTool({
      name: 'comfy_preset_manage', arguments: { action: 'apply', presetId },
    });
    expect(JSON.stringify(direct.content)).not.toMatch(/private-pass|hf-private-test/);
    expect(JSON.stringify(direct.content)).not.toContain(app.localServer.authToken);
    const valid = await openStudio({ presetId: 'break_dimension_cinema_lighting' });
    expect(valid.payload.loadedPreset?.ok).toBe(true);
  });
});
