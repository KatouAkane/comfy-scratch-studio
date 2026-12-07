import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AGY_HOST_CAPABILITIES,
  AGY_OPEN_TOOL_NAME,
  AGY_UI_MIME_TYPE,
  AGY_UI_RESOURCE_URI,
  createAgyMcpAppServer,
  jsonSchemaObjectToZodShape,
  resolveInitialAgySharedDir,
  startLocalStudioServer,
  type AgyMcpAppServerInstance,
  type AgyOpenToolStructuredPayload,
  type LocalStudioServerInstance,
} from '../src/adapters/agy/index.js';
import { formatPlainTextChatBridgeMessage } from '../src/adapters/agy/client-entry.js';
import {
  DEFAULT_DSH_CLIENT_BRIDGE,
  GalleryDrawer,
  PreviewStagePanel,
  StudioStore,
  type ChatPathBridgePayload,
  type ClientRuntimeBridge,
} from '../src/client/index.js';
import {
  buildPresetWorkspaceAst,
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  type GalleryArtworkRecord,
  type HostCapabilities,
} from '../src/shared/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

function sendRawHttp(options: {
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('T021-B: Antigravity MCP App Adapter, LocalStudioServer & Pure-Text Chat Bridge', () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    for (const srv of serversToClose.splice(0).reverse()) {
      await srv.close().catch(() => {});
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces 127.0.0.1 ephemeral bind, DNS-rebinding Host check, timing-safe token auth, strict non-wildcard CORS, and safe media path resolution', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-local-'));
    tempDirs.push(tmpRoot);

    const localServer: LocalStudioServerInstance = await startLocalStudioServer({
      dataDir: path.join(tmpRoot, 'plugin-data'),
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      autoDiscoverSharedDir: false,
      runtimeDeps: { runtimeTempDir: path.join(tmpRoot, 'runtime') },
    });
    serversToClose.push(localServer);

    const addr = localServer.server.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
    expect(addr.port).toBe(localServer.port);
    expect(localServer.authToken).toMatch(/^[a-f0-9]{64}$/);
    expect(localServer.tools.length).toBe(11);

    // 1. DNS-rebinding Host header blocked with 403 and ZERO CORS headers
    const badHost = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/health',
      headers: {
        Host: `evil.attacker.invalid:${localServer.port}`,
        Origin: 'https://evil.attacker.invalid',
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: localServer.authToken,
      },
    });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.headers['access-control-allow-origin']).toBeUndefined();

    // 2. Missing or wrong token rejected with 401 and ZERO Access-Control-Allow-Origin
    const unauth = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/health',
      headers: { Origin: 'https://sandbox-xyz.antigravity.local' },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers['access-control-allow-origin']).toBeUndefined();

    const wrongTok = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/health',
      headers: {
        Origin: 'https://sandbox-xyz.antigravity.local',
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: '0'.repeat(64),
      },
    });
    expect(wrongTok.statusCode).toBe(401);
    expect(wrongTok.headers['access-control-allow-origin']).toBeUndefined();

    // 3. Query `?token=` MUST be rejected on JSON & write routes (restricted strictly to GET SSE/media/stage)
    const queryOnHealth = await sendRawHttp({
      port: localServer.port,
      path: `/comfy-scratch/api/health?token=${localServer.authToken}`,
    });
    expect(queryOnHealth.statusCode).toBe(401);

    const queryOnWrite = await sendRawHttp({
      port: localServer.port,
      method: 'POST',
      path: `/comfy-scratch/api/settings?token=${localServer.authToken}`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ belowNormalPriority: false }),
    });
    expect(queryOnWrite.statusCode).toBe(401);

    // 4. OPTIONS preflight echoes exact Origin (never `*`), rejects wildcard/missing Origin
    const badOptions = await sendRawHttp({
      port: localServer.port,
      method: 'OPTIONS',
      path: '/comfy-scratch/api/settings',
      headers: { Origin: '*' },
    });
    expect(badOptions.statusCode).toBe(403);

    const validOptions = await sendRawHttp({
      port: localServer.port,
      method: 'OPTIONS',
      path: '/comfy-scratch/api/settings',
      headers: { Origin: 'null' },
    });
    expect(validOptions.statusCode).toBe(204);
    expect(validOptions.headers['access-control-allow-origin']).toBe('null');
    expect(validOptions.headers['access-control-allow-origin']).not.toBe('*');
    expect(validOptions.headers['access-control-allow-headers']).toContain(
      COMFY_SCRATCH_AUTH_TOKEN_HEADER,
    );
    expect(validOptions.headers['access-control-allow-headers']).toContain(
      COMFY_SCRATCH_CLIENT_CSRF_HEADER,
    );

    // 5. Authenticated GET /api/health & POST /api/settings succeed with exact Origin echo
    const authedHealth = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/health',
      headers: {
        Origin: 'https://sandbox-xyz.antigravity.local',
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: localServer.authToken,
      },
    });
    expect(authedHealth.statusCode).toBe(200);
    expect(authedHealth.headers['access-control-allow-origin']).toBe(
      'https://sandbox-xyz.antigravity.local',
    );
    expect(authedHealth.headers.vary).toBe('Origin');
    const healthJson = JSON.parse(authedHealth.body) as {
      ok: boolean;
      hostCapabilities: HostCapabilities;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.hostCapabilities).toEqual(AGY_HOST_CAPABILITIES);

    // 6. Pop-out /stage accepts `?token=` and propagates token into EventSource & write headers
    const stageResp = await sendRawHttp({
      port: localServer.port,
      path: `/comfy-scratch/stage?theme=dark&token=${localServer.authToken}`,
    });
    expect(stageResp.statusCode).toBe(200);
    expect(stageResp.headers['content-type']).toContain('text/html');
    expect(stageResp.body).toContain('withSessionToken');
    expect(stageResp.body).toContain('x-comfy-scratch-token');
    expect(stageResp.body).toContain('data-ds-dark-theme="true"');

    // 7. Token-authenticated SSE stream works with `?token=` and delivers snapshot
    const sseFirstChunk = await new Promise<{ statusCode: number; chunk: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: localServer.port,
            method: 'GET',
            path: `/comfy-scratch/api/events?token=${localServer.authToken}`,
            headers: { Origin: 'null' },
          },
          (res) => {
            res.once('data', (buf: Buffer) => {
              resolve({ statusCode: res.statusCode ?? 0, chunk: buf.toString('utf8') });
              req.destroy();
            });
          },
        );
        req.on('error', reject);
        req.end();
      },
    );
    expect(sseFirstChunk.statusCode).toBe(200);
    expect(sseFirstChunk.chunk).toContain('event: snapshot');

    // 8. GET /api/media/resolve-path returns real canonical path for raster PNG and rejects traversal/non-raster
    const inputDir = localServer.mounted.runtime.processManager.activeInputDir;
    await mkdir(inputDir, { recursive: true });
    const samplePng = path.join(inputDir, 'agy_probe_sample.png');
    await writeFile(
      samplePng,
      encodeDeterministicPng({ width: 16, height: 16, step: 12, totalSteps: 12, seed: 42, arch: 'krea2' }),
    );

    const mediaView = await sendRawHttp({
      port: localServer.port,
      path: `/comfy-scratch/api/media/view?type=input&filename=agy_probe_sample.png&token=${localServer.authToken}`,
      headers: { Origin: 'null' },
    });
    expect(mediaView.statusCode).toBe(200);
    expect(mediaView.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(mediaView.headers['cache-control']).toBe('no-store');

    const resolvedPathRes = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/media/resolve-path?type=input&filename=agy_probe_sample.png',
      headers: { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: localServer.authToken },
    });
    expect(resolvedPathRes.statusCode).toBe(200);
    const resolvedJson = JSON.parse(resolvedPathRes.body) as { ok: boolean; imagePath: string };
    expect(resolvedJson.ok).toBe(true);
    expect(resolvedJson.imagePath.toLowerCase()).toContain('agy_probe_sample.png');

    const traversalRes = await sendRawHttp({
      port: localServer.port,
      path: '/comfy-scratch/api/media/resolve-path?type=input&filename=..%2Fsecret.png',
      headers: { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: localServer.authToken },
    });
    expect(traversalRes.statusCode).toBe(400);
  });

  it('registers ui:// resource with loopback CSP, open_comfy_scratch (aux_pane + global) and all 11 tools over MCP protocol, and safely sanitizes bunko-illustrator recipes', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-mcp-'));
    tempDirs.push(tmpRoot);

    const mockHtmlPath = path.join(tmpRoot, 'app.html');
    await writeFile(
      mockHtmlPath,
      '<!doctype html><html><body><div id="comfy-agy-root"></div></body></html>',
      'utf8',
    );

    const agyServer: AgyMcpAppServerInstance = await createAgyMcpAppServer({
      dataDir: path.join(tmpRoot, 'plugin-data'),
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      autoDiscoverSharedDir: false,
      appHtmlPath: mockHtmlPath,
      runtimeDeps: { runtimeTempDir: path.join(tmpRoot, 'runtime') },
    });
    serversToClose.push(agyServer);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await agyServer.mcpServer.connect(serverTransport);

    const client = new Client({ name: 'test-agy-host', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);

    try {
      // 1. Verify UI resource registration & CSP whitelist
      const resources = await client.listResources();
      const uiRes = resources.resources.find((r) => r.uri === AGY_UI_RESOURCE_URI);
      expect(uiRes).toBeDefined();
      expect(uiRes?.mimeType).toBe(AGY_UI_MIME_TYPE);

      const readRes = await client.readResource({ uri: AGY_UI_RESOURCE_URI });
      expect(readRes.contents.length).toBe(1);
      const firstContent = readRes.contents[0] as {
        uri: string;
        mimeType?: string;
        text?: string;
        _meta?: {
          ui?: {
            prefersBorder?: boolean;
            csp?: { connectDomains?: string[]; resourceDomains?: string[] };
          };
        };
      };
      expect(firstContent.mimeType).toBe(AGY_UI_MIME_TYPE);
      expect(firstContent.text).toContain('comfy-agy-root');
      expect(firstContent._meta?.ui?.prefersBorder).toBe(false);
      expect(firstContent._meta?.ui?.csp?.connectDomains).toEqual([agyServer.localServer.origin]);
      expect(firstContent._meta?.ui?.csp?.resourceDomains).toEqual([agyServer.localServer.origin]);

      // 2. Verify 1 + 11 = 12 tools registered and open_comfy_scratch has aux_pane + global entrypoints
      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      expect(toolNames.length).toBe(12);
      expect(toolNames).toContain(AGY_OPEN_TOOL_NAME);
      expect(toolNames).toContain('comfy_workspace_get');
      expect(toolNames).toContain('comfy_workspace_patch');
      expect(toolNames).toContain('comfy_generate_submit');
      expect(toolNames).toContain('comfy_lora_search');
      expect(toolNames).toContain('comfy_train_prepare');
      expect(toolNames).toContain('comfy_workflow_import');
      expect(toolNames).toContain('comfy_gallery_manage');
      expect(toolNames).toContain('comfy_batch_sweep');

      const openTool = toolsList.tools.find((t) => t.name === AGY_OPEN_TOOL_NAME);
      const openMeta = openTool?._meta as Record<string, unknown> | undefined;
      expect((openMeta?.ui as Record<string, unknown> | undefined)?.resourceUri).toBe(
        AGY_UI_RESOURCE_URI,
      );
      const agyUiMeta = openMeta?.['com.google.antigravity/ui'] as
        | { entrypoints?: Array<{ type: string; title: string }> }
        | undefined;
      expect(agyUiMeta?.entrypoints?.map((e) => e.type)).toEqual(['aux_pane', 'global']);

      // 3. Call open_comfy_scratch with empty `{}` (entrypoint launch contract)
      const emptyOpen = await client.callTool({ name: AGY_OPEN_TOOL_NAME, arguments: {} });
      const structured = emptyOpen.structuredContent as unknown as AgyOpenToolStructuredPayload;
      expect(structured.apiBaseUrl).toBe(agyServer.localServer.apiBaseUrl);
      expect(structured.authToken).toBe(agyServer.localServer.authToken);
      expect(structured.initialView).toBe('studio');
      expect(Buffer.byteLength(JSON.stringify(structured), 'utf8')).toBeLessThan(8 * 1024);
      // Auth token MUST NOT leak into model-facing text `content`
      const modelText = (emptyOpen.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? '')
        .join('\n');
      expect(modelText).not.toContain(agyServer.localServer.authToken);

      // 4. Call open_comfy_scratch with tampered bunko-illustrator *_scratch_recipe.json (tileSize=256 -> sanitized to 512/64, stays review_first!)
      const recipeAst = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
        gateMode: 'auto_run',
        tier: 'balanced_864p',
      });
      const tamperedBlocks = { ...recipeAst.blocks };
      const vaeBlock = Object.values(tamperedBlocks).find((b) => b.kind === 'vae_unified_codec')!;
      tamperedBlocks[vaeBlock.id] = {
        ...vaeBlock,
        params: { ...vaeBlock.params, tileSize: 256, overlap: 32, locked512x64: false },
      };
      const recipeFile = path.join(tmpRoot, 'shot_01_scratch_recipe.json');
      await writeFile(
        recipeFile,
        JSON.stringify({ ...recipeAst, title: '轻小说卷首彩插', blocks: tamperedBlocks }, null, 2),
        'utf8',
      );

      const recipeOpen = await client.callTool({
        name: AGY_OPEN_TOOL_NAME,
        arguments: { recipePath: recipeFile, initialView: 'studio' },
      });
      const recipeStructured = recipeOpen.structuredContent as unknown as AgyOpenToolStructuredPayload;
      expect(recipeStructured.loadedRecipe?.ok).toBe(true);
      expect(recipeStructured.loadedRecipe?.appliedToCanvas).toBe(true);
      // Must preserve review_first gate (zero silent generation!)
      expect(recipeStructured.workspaceSummary.gateMode).toBe('review_first');
      expect(recipeStructured.workspaceSummary.arch).toBe('illustrious');

      // 5. Reject non-json/png recipePath safely
      const badRecipe = path.join(tmpRoot, 'malicious.txt');
      await writeFile(badRecipe, 'not a recipe', 'utf8');
      const rejectedOpen = await client.callTool({
        name: AGY_OPEN_TOOL_NAME,
        arguments: { recipePath: badRecipe },
      });
      const rejStruct = rejectedOpen.structuredContent as unknown as AgyOpenToolStructuredPayload;
      expect(rejStruct.loadedRecipe?.ok).toBe(false);
      expect(rejStruct.loadedRecipe?.appliedToCanvas).toBe(false);

      // 6. Execute comfy_generate_submit over MCP under review_first -> blocked awaiting approval (0 jobs enqueued)
      const genCall = await client.callTool({
        name: 'comfy_generate_submit',
        arguments: { targetQueue: 'normal' },
      });
      const genStruct = genCall.structuredContent as Record<string, unknown>;
      expect(genStruct.status).toBe('awaiting_user_approval');
      expect(genStruct.accepted).toBe(false);
      expect(genStruct.gateMode).toBe('review_first');
      expect(agyServer.localServer.mounted.getHealthSnapshot().queueDepth).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('converts all 11 ComfyAgentToolDefinition JSON Schemas cleanly into Zod schemas', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-zod-'));
    tempDirs.push(tmpRoot);

    const localServer = await startLocalStudioServer({
      dataDir: path.join(tmpRoot, 'data'),
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      autoDiscoverSharedDir: false,
      runtimeDeps: { runtimeTempDir: path.join(tmpRoot, 'runtime') },
    });
    serversToClose.push(localServer);

    expect(localServer.tools.length).toBe(11);
    for (const def of localServer.tools) {
      const shape = jsonSchemaObjectToZodShape(def.parameters);
      const schema = z.object(shape);
      expect(schema).toBeDefined();
    }

    // Verify nested objects & unions on comfy_workspace_patch and comfy_batch_sweep
    const patchDef = localServer.tools.find((t) => t.name === 'comfy_workspace_patch')!;
    const patchSchema = z.object(jsonSchemaObjectToZodShape(patchDef.parameters));
    expect(
      patchSchema.safeParse({
        tier: 'balanced_864p',
        seed: 42,
        addLora: { loraName: 'style.safetensors', strengthModel: 0.7 },
      }).success,
    ).toBe(true);
    expect(patchSchema.safeParse({ tier: 'invalid_tier' }).success).toBe(false);

    const sweepDef = localServer.tools.find((t) => t.name === 'comfy_batch_sweep')!;
    const sweepSchema = z.object(jsonSchemaObjectToZodShape(sweepDef.parameters));
    expect(
      sweepSchema.safeParse({
        action: 'plan_xy_grid',
        xAxisKind: 'steps',
        xValues: [12, 16, '20'],
      }).success,
    ).toBe(true);
  });

  it('gates 「发给当前对话」 strictly on aux_pane supportsChatBridge, resists SSE overwrite in global view, and delivers plain-text-only paths without image bytes', async () => {
    const sentPayloads: ChatPathBridgePayload[] = [];
    const sampleGalleryEntry: GalleryArtworkRecord = {
      entryId: 'gal_test_01',
      jobId: 'job_test_01',
      createdAt: '2026-12-07T12:00:00.000Z',
      starred: true,
      titleZh: '破次元影院光影 · 少女',
      arch: 'krea2',
      tier: 'balanced_864p',
      seed: 102488,
      totalSteps: 12,
      positivePromptPreview: 'cinematic portrait in rain, rim lighting',
      baseModelName: 'krea2_turbo_fp8_scaled.safetensors',
      loraNames: ['cinema_rim.safetensors'],
      imageUrls: ['comfy-scratch/api/media/view?type=gallery&filename=gal_test_01.png'],
      workspaceSnapshot: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
    };

    // 1. aux_pane bridge: supportsChatBridge = true -> button visible & sends plain text path
    const auxBridge: ClientRuntimeBridge = {
      apiBaseUrl: 'http://127.0.0.1:49999/comfy-scratch',
      authToken: 'tok-test',
      capabilities: { ...AGY_HOST_CAPABILITIES, supportsChatBridge: true },
      async sendPathToConversation(payload) {
        sentPayloads.push(payload);
      },
    };
    const auxStore = new StudioStore({
      runtimeBridge: auxBridge,
      transport: {
        resolveMediaDiskPath: async () => 'E:\\Comfy-Shared\\gallery\\assets\\gal_test_01.png',
      },
    });
    auxStore.applyServerEnvelope({
      type: 'snapshot',
      seq: 1,
      timestamp: '2026-12-07T12:00:00.000Z',
      payload: {
        galleryEntries: [sampleGalleryEntry],
        health: {
          ...auxStore.getSnapshot().health,
          hostCapabilities: AGY_HOST_CAPABILITIES,
        },
      },
    });
    auxStore.openGalleryDrawer();

    const auxStageHtml = renderToStaticMarkup(
      React.createElement(PreviewStagePanel, {
        variant: 'dock',
        store: auxStore,
        snapshot: auxStore.getSnapshot(),
      }),
    );
    expect(auxStageHtml).toContain('data-stage-action="send-to-chat"');
    expect(auxStageHtml).toContain('发给当前对话');

    const auxGalleryHtml = renderToStaticMarkup(
      React.createElement(GalleryDrawer, {
        store: auxStore,
        snapshot: auxStore.getSnapshot(),
      }),
    );
    expect(auxGalleryHtml).toContain('data-gallery-action="send-to-chat"');

    const ok = await auxStore.sendArtworkToConversation({
      title: sampleGalleryEntry.titleZh,
      imageUrl: sampleGalleryEntry.imageUrls[0],
      seed: sampleGalleryEntry.seed,
      arch: sampleGalleryEntry.arch,
      tier: '中档 864p',
      totalSteps: sampleGalleryEntry.totalSteps,
      baseModelName: sampleGalleryEntry.baseModelName,
      loraNames: sampleGalleryEntry.loraNames,
      positivePromptPreview: sampleGalleryEntry.positivePromptPreview,
    });
    expect(ok).toBe(true);
    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0]?.imagePath).toBe('E:\\Comfy-Shared\\gallery\\assets\\gal_test_01.png');
    expect(sentPayloads[0]?.seed).toBe(102488);
    expect(sentPayloads[0]?.summaryText).toContain('E:\\Comfy-Shared\\gallery\\assets\\gal_test_01.png');
    expect(sentPayloads[0]?.summaryText).not.toContain('data:image/');

    // Defense-in-depth sanitizer strips accidental base64 image data URIs
    const scrubbed = formatPlainTextChatBridgeMessage({
      title: 'Test',
      summaryText: 'Path: /a/b.png\nBlob: data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
    });
    expect(scrubbed).not.toContain('iVBORw0KGgo');
    expect(scrubbed).toContain('[image-data-omitted]');

    // 2. global view bridge: supportsChatBridge = false -> MUST remain false even after server SSE snapshot!
    const globalBridge: ClientRuntimeBridge = {
      apiBaseUrl: 'http://127.0.0.1:49999/comfy-scratch',
      authToken: 'tok-test',
      capabilities: { ...AGY_HOST_CAPABILITIES, supportsChatBridge: false },
      async sendPathToConversation() {
        throw new Error('Must not be called in global view');
      },
    };
    const globalStore = new StudioStore({ runtimeBridge: globalBridge, transport: {} });
    globalStore.applyServerEnvelope({
      type: 'snapshot',
      seq: 1,
      timestamp: '2026-12-07T12:00:00.000Z',
      payload: {
        galleryEntries: [sampleGalleryEntry],
        health: {
          ...globalStore.getSnapshot().health,
          hostCapabilities: { ...AGY_HOST_CAPABILITIES, supportsChatBridge: true },
        },
      },
    });
    expect(globalStore.getSnapshot().hostCapabilities.supportsChatBridge).toBe(false);
    globalStore.openGalleryDrawer();

    const globalStageHtml = renderToStaticMarkup(
      React.createElement(PreviewStagePanel, {
        variant: 'wide',
        store: globalStore,
        snapshot: globalStore.getSnapshot(),
      }),
    );
    expect(globalStageHtml).not.toContain('data-stage-action="send-to-chat"');
    const globalGalleryHtml = renderToStaticMarkup(
      React.createElement(GalleryDrawer, {
        store: globalStore,
        snapshot: globalStore.getSnapshot(),
      }),
    );
    expect(globalGalleryHtml).not.toContain('data-gallery-action="send-to-chat"');

    // 3. Default DSH bridge -> ZERO chat bridge buttons, ZERO regression
    const dshStore = new StudioStore({ runtimeBridge: DEFAULT_DSH_CLIENT_BRIDGE, transport: {} });
    expect(dshStore.getSnapshot().hostCapabilities.supportsChatBridge).toBe(false);
    expect(dshStore.getSnapshot().hostCapabilities.showBuiltinSettingsTab).toBe(false);
  });

  it('auto-discovers existing DSH shared dir or local distro asset root while isolating AGY state dir', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021b-discover-'));
    tempDirs.push(tmpRoot);

    const fakeDshHome = path.join(tmpRoot, 'dsh-home');
    const fakeDshShared = path.join(fakeDshHome, 'storages', 'comfy-scratch-shared');
    await mkdir(fakeDshShared, { recursive: true });

    const discoveredFromDsh = await resolveInitialAgySharedDir({
      dataDir: path.join(tmpRoot, 'agy-data'),
      dshHome: fakeDshHome,
      scanDistros: async () => [],
    });
    expect(discoveredFromDsh).toBe(fakeDshShared);

    const fallbackIsolated = await resolveInitialAgySharedDir({
      dataDir: path.join(tmpRoot, 'agy-data'),
      autoDiscover: false,
    });
    expect(fallbackIsolated).toBe(path.join(tmpRoot, 'agy-data', 'shared'));
  });
});
