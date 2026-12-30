import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { expect, it, vi } from 'vitest';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import { apply } from '../src/host/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

it('D18 authenticates the existing Host paths; only a reviewed current sketch emits a temporary result', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'comfy-sketch-host-'));
  const simulator = new Rx9070XtSimulator({ stepIntervalMs: 2 });
  const tools = new Map<string, ToolDefinition>();
  let handle: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
  const cleanup: Array<() => void | Promise<void>> = [];
  const ctx = {
    webServer: { register(route: { handler: typeof handle }) { handle = route.handler; return () => { handle = undefined; }; } },
    connection: { requestRejection: () => undefined },
    tools: { register(tool: ToolDefinition) { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } },
    get() { return undefined; }, on() { return () => {}; },
    effect(fn: () => void | (() => void | Promise<void>)) {
      const release = fn(); if (release) cleanup.push(release); return () => release?.();
    },
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (handle) void handle(req, res);
    else res.writeHead(503).end();
  });
  try {
    apply(ctx, { simulatorMode: 'rx9070xt_twin', comfySharedDir: path.join(root, 'shared'),
      defaultGateMode: 'review_first', defaultTier: 'safe_720p' },
    { simulator, runtimeTempDir: path.join(root, 'runtime') });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/';
    const base = origin + 'comfy-scratch';
    const put = (body: object, site = 'same-origin') => fetch(base + '/api/workspace', {
      method: 'PUT', headers: { 'content-type': 'application/json', 'sec-fetch-site': site }, body: JSON.stringify(body),
    });
    const offer = (body: object) => fetch(base + '/api/queue/submit', {
      method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(body),
    });
    const read = async (suffix: string) => (await fetch(base + suffix)).json();
    const before = await read('/api/workspace');
    const baseRevision = before.workspaceRevision;
    const cfg = { action: 'configure_live_sketch' } as const;
    expect((await put({ ...cfg, op: 'open', mode: 'manual', baseRevision }, 'cross-site')).status).toBe(403);
    expect((await put({ ...cfg, op: 'open', mode: 'live', consent: true, baseRevision })).status).toBe(403);
    expect((await put({ ...cfg, op: 'open', mode: 'manual', baseRevision: baseRevision + 1 })).status).toBe(409);
    const opened = await put({ ...cfg, op: 'open', mode: 'manual', baseRevision });
    expect(opened.status).toBe(200);
    const sessionId = (await opened.json()).state.sessionId;
    const pngBase64 = encodeDeterministicPng({ arch: 'illustrious', width: 32, height: 32, seed: 1, step: 1, totalSteps: 1 }).toString('base64');
    const frame = { action: 'submit_sketch_frame', sessionId, sequence: 1, trigger: 'manual', guidePct: 60, pngBase64 };
    expect((await offer(frame)).status).toBe(403);
    const tool = tools.get('comfy_generate_submit')!;
    expect(await tool.execute({ action: 'submit_sketch_frame', userApproved: true }, { signal: new AbortController().signal }))
      .toMatchObject({ accepted: false, status: 'awaiting_user_approval', job: null });
    expect((await read('/api/queue')).jobs).toEqual([]);
    const accepted = await offer({ ...frame, userApproved: true });
    expect(accepted.status).toBe(202);
    const tag = (await accepted.json()).tag;
    expect(tag).toMatchObject({ sessionId, sequence: 1, generation: 1 });
    expect((await offer({ ...frame, userApproved: true })).status).toBe(409);
    const done = await vi.waitFor(async () => {
      const body = await (await put({ ...cfg, op: 'status' })).json();
      expect(body.state?.phase).toBe('succeeded');
      return body.state;
    }, { timeout: 7000 });
    expect(done.tag).toEqual(tag);
    expect(done.jobId).toBeUndefined();
    expect(done.resultRef).toContain('type=temp');
    const media = new URL(done.resultRef, origin);
    const image = await fetch(media);
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect((await fetch(media.href.replace('/view?', '/resolve-path?'))).status).toBe(404);
    expect((await read('/api/workspace')).workspaceRevision).toBe(baseRevision);
    expect((await read('/api/queue')).jobs).toEqual([]);
    expect(await readdir(simulator.outputDir)).toEqual([]);

    const replay = await fetch(base + '/api/events', { signal: AbortSignal.timeout(3000) });
    const reader = replay.body!.getReader();
    try {
      const decoder = new TextDecoder();
      let wire = '';
      while (!wire.includes(done.resultRef)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        wire += decoder.decode(chunk.value, { stream: true });
      }
      expect(wire).toContain('event: sketch_state');
      expect(wire).toContain(done.resultRef);
    } finally { await reader.cancel(); }
    expect((await put({ ...cfg, op: 'close', sessionId })).status).toBe(200);
    expect((await fetch(media)).status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const release of cleanup.reverse()) await release();
    await simulator.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 12000);
